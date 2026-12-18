import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type { Config } from '../../src/config.js';
import { runJob, type EffectRecord, type JobInput } from '../../src/job.js';
import { appendJsonlLine, readJsonFile, writeJsonFile } from '../../src/store.js';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';

const execute = promisify(execFile);

async function command(file: string, args: string[], cwd?: string): Promise<string> {
  try {
    return (await execute(file, args, { cwd, timeout: 10_000 })).stdout.trim();
  } catch (error) {
    const detail = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`${file} ${args.join(' ')} failed: ${detail.message ?? String(error)}\n${detail.stdout ?? ''}\n${detail.stderr ?? ''}`);
  }
}
const environmentDirectory = process.env.CHAOS_DIRECTORY;
if (environmentDirectory === undefined) throw new Error('CHAOS_DIRECTORY is required.');
const directory: string = environmentDirectory;
console.error(`CHAOS worker start pid=${process.pid} directory=${directory} resume=${process.env.CHAOS_RESUME === '1'} kill=${process.env.CHAOS_KILL_POINT ?? 'none'}`);
const paths = {
  setup: path.join(directory, 'setup.json'),
  requests: path.join(directory, 'requests.jsonl'),
  points: path.join(directory, 'kill-points.jsonl'),
  result: path.join(directory, 'result.json'),
  failure: path.join(directory, 'failure.json'),
};
type PullRequest = { number: number; title: string; state: string; merged_at: string | null; head: { ref: string }; body: string | null; html_url: string };
type Setup = { repositoryDir: string; worktreeDir: string; runDirectory: string; githubUrl: string; sonarUrl: string; modelUrl: string };
type RequestRecord = { service: string; method: string; url: string; mutation?: string };

async function git(repositoryDir: string, args: string[]): Promise<string> {
  return command('git', args, repositoryDir);
}

async function serve(handler: (request: IncomingMessage, response: ServerResponse, body: unknown) => Promise<void>): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { text += chunk; });
    request.on('end', () => {
      let body: unknown = null;
      try { body = text === '' ? null : JSON.parse(text); } catch { response.writeHead(400).end(); return; }
      handler(request, response, body).catch((error: unknown) => {
        response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Fake server has no port.');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function recordRequest(record: RequestRecord): Promise<void> {
  await appendJsonlLine(paths.requests, record);
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

async function githubServer(state: { pullRequest: PullRequest | null }): Promise<{ server: Server; url: string }> {
  return serve(async (request, response, body) => {
    const url = new URL(request.url ?? '/', 'https://github.invalid');
    await recordRequest({ service: 'github', method: request.method ?? '', url: request.url ?? '', ...(request.method === 'GET' ? {} : { mutation: `${request.method} ${url.pathname}` }) });
    if (request.method === 'GET' && url.pathname === '/repos/owner/repository/pulls') {
      response.end(JSON.stringify(state.pullRequest === null ? [] : [state.pullRequest]));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/repos/owner/repository/pulls') {
      if (state.pullRequest !== null) throw new Error('Duplicate pull request creation.');
      const input = object(body);
      state.pullRequest = {
        number: 17, title: String(input.title), state: 'open', merged_at: null,
        head: { ref: String(input.head) }, body: String(input.body), html_url: 'https://github.invalid/pull/17',
      };
    } else if (request.method === 'PATCH' && url.pathname === '/repos/owner/repository/pulls/17' && state.pullRequest !== null) {
      const input = object(body);
      state.pullRequest = { ...state.pullRequest, title: String(input.title), body: String(input.body) };
    } else if (request.method === 'PUT' && url.pathname === '/repos/owner/repository/pulls/17/merge' && state.pullRequest !== null) {
      if (state.pullRequest.merged_at !== null) throw new Error('Duplicate merge.');
      state.pullRequest = { ...state.pullRequest, state: 'closed', merged_at: '2026-04-02T23:00:00.000Z' };
      response.end(JSON.stringify({ merged: true }));
      return;
    } else {
      response.writeHead(404).end(JSON.stringify({ message: 'Not found.' }));
      return;
    }
    response.end(JSON.stringify(state.pullRequest));
    await writeJsonFile(path.join(directory, 'github-state.json'), state);
  });
}

function modelMessage(model: string, call: number): Record<string, unknown> {
  if (model === 'reviewer-model') return { role: 'assistant', content: '{"approved":true,"reason":"Focused change, tests and gate pass."}' };
  if (call === 0) return { role: 'assistant', content: 'Delegating to Tirion.', tool_calls: [{ id: 'chaos-fix', type: 'function', function: {
    name: 'run_tirion', arguments: JSON.stringify({ instruction: 'Change src/example.ts only.', file: 'src/example.ts', branch: 'crew/S123' }),
  } }] };
  return { role: 'assistant', content: 'Tirion made the requested change.' };
}

async function modelServer(): Promise<{ server: Server; url: string }> {
  return serve(async (request, response, body) => {
    await recordRequest({ service: 'model', method: request.method ?? '', url: request.url ?? '' });
    const model = String(object(body).model);
    // The real chat-completions API is stateless: a replacement process sends a
    // fresh conversation, not a request ordinal left over from the crashed one.
    const messages = Array.isArray(object(body).messages) ? object(body).messages as unknown[] : [];
    const hasToolResult = messages.some((item) => object(item).role === 'tool');
    const message = modelMessage(model, hasToolResult ? 1 : 0);
    await appendJsonlLine(path.join(directory, 'models.jsonl'), { model, message });
    const toolCalls = Array.isArray(message.tool_calls)
      ? (message.tool_calls as Array<Record<string, unknown>>).map((call) => ({ ...call, index: 0 }))
      : undefined;
    const chunk = {
      id: 'chaos-model-response', object: 'chat.completion.chunk', created: 0, model,
      choices: [{
        index: 0,
        delta: { role: 'assistant', content: message.content, ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }) },
        finish_reason: toolCalls === undefined ? 'stop' : 'tool_calls',
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    if (object(body).stream !== true) {
      const completion = {
        ...chunk,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: toolCalls === undefined ? 'stop' : 'tool_calls' }],
      };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(completion));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
}

async function createRepository(): Promise<{ repositoryDir: string; worktreeDir: string }> {
  const repositoryDir = path.join(directory, 'repository');
  const remoteDir = path.join(directory, 'remote');
  const worktreeDir = path.join(directory, 'worktree');
  await mkdir(repositoryDir, { recursive: true });
  await command('git', ['init', '--initial-branch=main', repositoryDir]);
  await git(repositoryDir, ['config', 'user.email', 'chaos@example.test']);
  await git(repositoryDir, ['config', 'user.name', 'Chaos Test']);
  await git(repositoryDir, ['config', 'protocol.file.allow', 'always']);
  await git(repositoryDir, ['config', 'core.repositoryFormatVersion', '0']);
  await mkdir(path.join(repositoryDir, 'src'), { recursive: true });
  await writeFile(path.join(repositoryDir, 'src', 'example.ts'), 'export const answer = 1;\n');
  await writeFile(path.join(repositoryDir, 'package.json'), JSON.stringify({ name: 'chaos-target', private: true, type: 'module', scripts: { test: 'node --test' } }));
  await writeFile(path.join(repositoryDir, 'example.test.js'), 'import { test } from \'node:test\';\n');
  await git(repositoryDir, ['add', '-A']);
  await git(repositoryDir, ['commit', '-m', 'Initial target repository']);
  // A shared bare clone is a real Git remote. Its shared object store also works
  // on hosts that reject receive-pack's cross-directory hard-link migration.
  await command('git', ['clone', '--shared', '--bare', repositoryDir, remoteDir]);
  await git(repositoryDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repositoryDir, ['push', '-u', 'origin', 'main']);
  await git(repositoryDir, ['branch', 'night/2026-04-02']);
  await git(repositoryDir, ['push', 'origin', 'night/2026-04-02']);
  await git(repositoryDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return { repositoryDir, worktreeDir };
}

async function fakeTirion(): Promise<string> {
  const bin = path.join(directory, 'bin');
  const executable = path.join(bin, 'tirion');
  await mkdir(bin, { recursive: true });
  const script = [
    '#!/usr/bin/env node',
    "import { appendFile, writeFile } from 'node:fs/promises';",
    "await writeFile('src/example.ts', 'export const answer = 2;\\n');",
    "await appendFile(" + JSON.stringify(path.join(directory, 'tirion-runs.jsonl')) + ", JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');",
    "console.log(JSON.stringify({ type: 'stream_header', data: { session_id: 'chaos-session' } }));",
    "console.log(JSON.stringify({ type: 'text_delta', data: 'Fixed the issue.' }));",
    "console.log(JSON.stringify({ type: 'run_outcome', data: { outcome: { status: 'completed' } } }));",
    "console.log(JSON.stringify({ type: 'terminal', data: {} }));",
    '',
  ].join('\n');
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  return bin;
}

async function sonarServer(): Promise<{ server: Server; url: string }> {
  return serve(async (request, response) => {
    await recordRequest({ service: 'sonar', method: request.method ?? '', url: request.url ?? '' });
    response.end(JSON.stringify({ projectStatus: { status: 'OK', conditions: [] } }));
  });
}

async function configure(setup: Setup, bin: string): Promise<void> {
  const config: Config = {
    sonarHost: setup.sonarUrl, sonarToken: 'chaos-sonar', githubToken: 'chaos-github', githubApiUrl: setup.githubUrl,
    githubOwner: 'owner', githubRepo: 'repository', baseBranch: 'master', omegaApiKey: 'chaos-model', omegaModelEndpoint: setup.modelUrl,
    scoutModel: 'scout-model', fixerModel: 'fixer-model', reviewerModel: 'reviewer-model', reporterModel: 'reporter-model',
    fixerModelMaker: 'Maker A', reviewerModelMaker: 'Maker B', prepareTimeoutMs: 5_000,
    maxHours: 1, maxFilesPerChange: 2, maxLinesPerChange: 20,
  };
  const input: JobInput = { issueKey: 'S123', runId: 'chaos', file: 'src/example.ts', instruction: 'Change src/example.ts only.' };
  const killPoint = process.env.CHAOS_KILL_POINT;
  console.error(`chaos worker: selected ${killPoint ?? 'none'}`);
  const observed = new Set<string>();
  const recordKillPoint = async (point: { id: string; record?: EffectRecord; checkpoint?: AgentWorkflowCheckpoint }): Promise<void> => {
    if (observed.has(point.id)) return;
    observed.add(point.id);
    await appendJsonlLine(paths.points, point);
  };
  const journalPath = path.join(setup.runDirectory, 'S123.tool-journal.json');
  const crashJournalPath = path.join(directory, 'crash-tool-journal.json');
  let killed = false;
  const kill = async (id: string): Promise<void> => {
    if (id !== killPoint || killed) return;
    killed = true;
    // Preserve the complete crash-era state. Resuming a newer checkpoint against
    // this older journal would hide ordering bugs rather than test recovery.
    try { await copyFile(journalPath, crashJournalPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await rm(crashJournalPath, { force: true });
    }
    process.kill(process.pid, 'SIGKILL');
  };
  const observe = async (record: EffectRecord): Promise<void> => {
    if (record.step !== 'effect') return;
    const id = `${record.outcome}:${record.detail}`;
    console.error(`chaos worker: observed ${id}`);
    await recordKillPoint({ id, record });
    await kill(id);
  };
  const effectExecuted = async (record: EffectRecord): Promise<void> => {
    const id = `executed:${record.detail ?? ''}`;
    console.error(`chaos worker: observed ${id}`);
    await recordKillPoint({ id });
    await kill(id);
  };
  const checkpoint = async (value: AgentWorkflowCheckpoint): Promise<void> => {
    const id = `checkpoint:${value.superstep}:${value.phase}:${value.completedNodeIds.at(-1) ?? 'input'}`;
    console.error(`chaos worker: observed ${id}`);
    await recordKillPoint({ id, checkpoint: value });
    await kill(id);
  };
  const execution = await runJob(config, input, {
    checkpointDir: setup.runDirectory, effectsPath: path.join(setup.runDirectory, 'effects.jsonl'),
    repositoryDir: setup.repositoryDir, worktreeDir: setup.worktreeDir, baseBranch: 'night/2026-04-02',
    onEffect: observe, onCheckpoint: checkpoint, onEffectExecuted: effectExecuted,
    providers: undefined,
    dependencies: { gatePolls: 1, gateIntervalMs: 1, timeoutMs: 15_000, prepareTimeoutMs: 5_000 },
  });
  await writeJsonFile(paths.result, execution);
}

async function main(): Promise<void> {
  const bin = path.join(directory, 'bin');
  let setup: Setup;
  let state: { pullRequest: PullRequest | null };
  if (process.env.CHAOS_RESUME === '1') {
    setup = await readJsonFile<Setup>(paths.setup);
    state = await readJsonFile<{ pullRequest: PullRequest | null }>(path.join(directory, 'github-state.json'));
    const journalPath = path.join(setup.runDirectory, 'S123.tool-journal.json');
    try { await copyFile(path.join(directory, 'crash-tool-journal.json'), journalPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await rm(journalPath, { force: true });
    }
  } else {
    const repository = await createRepository();
    await fakeTirion();
    state = { pullRequest: null };
    setup = { ...repository, runDirectory: path.join(directory, 'run'), githubUrl: '', sonarUrl: '', modelUrl: '' };
    await mkdir(setup.runDirectory, { recursive: true });
  }
  await writeJsonFile(path.join(directory, 'github-state.json'), state);
  const github = await githubServer(state);
  const sonar = await sonarServer();
  const model = await modelServer();
  setup = { ...setup, githubUrl: github.url, sonarUrl: sonar.url, modelUrl: model.url };
  await writeJsonFile(paths.setup, setup);
  try {
    await configure(setup, bin);
  } finally {
    for (const server of [github.server, sonar.server, model.server]) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

main().catch(async (error: unknown) => {
  await writeJsonFile(paths.failure, { error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
});
