import { deepEqual, equal, match, ok, rejects, strictEqual } from 'node:assert';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../src/config.js';
import {
  branchForIssue, checkpointPath, createJobTools, defineJobWorkflow, readJobResult, readReviewDecision, readTirionResult,
  runJob, settleJob, durableOutsideEffect, waitForGate, setExecFileImplementation, type EffectRecord, type JobDependencies, type JobInput, type JobCheckpoint, type SettlementFacts,
} from '../src/job.js';
import { NothingToPublishError } from '../src/github.js';

const realExecFile = promisify(execFileCallback);
test.afterEach(() => setExecFileImplementation(realExecFile));

const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'sonar-token', sonarProjectKey: 'owner_repo',
  githubToken: 'github-token', githubOwner: 'owner', githubRepo: 'repo', baseBranch: 'master',
  omegaApiKey: 'model-key', omegaModelEndpoint: 'https://models.example.test/v1',
  scoutModel: 'scout-model', fixerModel: 'fixer-model', reviewerModel: 'reviewer-model', reporterModel: 'reporter-model',
  fixerModelMaker: 'OpenAI', reviewerModelMaker: 'Anthropic', prepareTimeoutMs: 5000,
  maxHours: 8, maxFilesPerChange: 2, maxLinesPerChange: 30,
};
const input: JobInput = { runId: 'job-test', issueKey: 'S123', file: 'src/example.ts', instruction: 'Fix this issue.' };
const facts: SettlementFacts = {
  issueKey: 'S123', branch: 'crew/S123', prNumber: '17',
  checks: { passed: true, testsPassed: true, files: 1, lines: 4, reason: 'Local checks passed.', diff: 'diff --git a/src/example.ts b/src/example.ts' },
  qualityGateOk: true, review: { approved: true, reason: 'Correct fix.' }, reviewValid: true,
};
const provider = (id: string, answer: string | object = 'unused') => functionModel({ id, respond: () => answer });
const providers = [provider('crew-scout'), provider('crew-fixer'), provider('crew-reviewer'), provider('crew-reporter')];
const fixerProvider = () => functionModel({ id: 'crew-fixer', respond: (_request, { call }) => call === 1
  ? { content: 'Delegating.', toolCalls: [{ id: 'fix', name: 'run_tirion', arguments: { instruction: input.instruction, file: input.file, branch: 'crew/S123' } }] }
  : 'Tirion made the requested change.' });

function dependencies(worktreeDir: string, overrides: Partial<JobDependencies> = {}): Partial<JobDependencies> {
  return {
    repositoryDir: '/repo', worktreeDir, projectKey: 'project', timeoutMs: 5000, gatePolls: 1,
    addWorktree: async () => { await mkdir(worktreeDir, { recursive: true }); },
    createWorktree: async () => { await mkdir(worktreeDir, { recursive: true }); },
    fetchNightlyBranch: async () => {},
    worktreeExists: async () => true,
    removeWorktree: async () => { await rm(worktreeDir, { recursive: true, force: true }); },
    runTirion: async () => ({ exitCode: 0, summary: 'Fixed.', sessionId: 'session-1' }),
    runPrepareCommand: async () => true,
    runTests: async () => true,
    checkDiffLimits: async () => ({ withinLimits: true, files: 1, lines: 4 }),
    checkChangedFiles: async () => true,
    getDiffStats: async () => ({ files: 1, lines: 4 }),
    getCommitSha: async () => '0123456789abcdef0123456789abcdef01234567',
    updatePullRequest: async () => {},
    getDiff: async () => 'diff --git a/src/example.ts b/src/example.ts\n+const fixed = true;',
    branchExistsOnOrigin: async () => false,
    commit: async () => {}, push: async () => {},
    findPullRequest: async () => null, openPullRequest: async () => '17', mergePullRequest: async () => {},
    getQualityGateStatus: async () => true, sleep: async () => {},
    ...overrides,
  };
}

function callArguments(record: { name: string; args: unknown[] }): Record<string, unknown> {
  return Object.fromEntries(record.args.map((argument, index) => [index, argument]));
}

test('branch and settlement rules fail closed on each missing merge condition', () => {
  equal(branchForIssue('S-123.a'), 'crew/S-123.a');
  for (const key of ['', 'bad/key', 'bad key', '-bad', 'bad\nkey']) throwsForBranch(key);
  equal(settleJob(facts).status, 'merged');
  deepEqual(settleJob({ ...facts, checks: { ...facts.checks, passed: false, reason: 'Tests failed.' } }).status, 'dropped');
  equal(settleJob({ ...facts, qualityGateOk: false }).status, 'left_open');
  equal(settleJob({ ...facts, review: { approved: false, reason: 'Wrong abstraction.' } }).reason, 'Reviewer rejected: Wrong abstraction.');
  equal(settleJob({ ...facts, reviewValid: false }).status, 'left_open');
});

function throwsForBranch(value: string): void {
  let threw = false;
  try { branchForIssue(value); } catch { threw = true; }
  equal(threw, true, `unsafe issue key should fail: ${JSON.stringify(value)}`);
}

test('a job gate waits through NOT_READY then accepts OK with a fake clock', async () => {
  let time = Date.parse('2026-04-02T22:00:00.000Z');
  let polls = 0;
  const deps = {
    ...dependencies('/repo/worktree'),
    gatePolls: 5,
    gateIntervalMs: 60_000,
    now: () => new Date(time),
    sleep: async (milliseconds: number) => { time += milliseconds; },
    getQualityGateStatus: async () => {
      polls += 1;
      return { status: polls === 1 ? 'NOT_READY' as const : 'OK' as const, conditions: [], readAt: new Date(time).toISOString() };
    },
  } as JobDependencies;
  const result = await waitForGate(deps, input, jobPublish(time));
  equal(result.passed, true);
  equal(result.status, 'OK');
  equal(polls, 2);
  equal(time, Date.parse('2026-04-02T22:01:00.000Z'));
});

test('a job gate still NOT_READY after 31 minutes stops waiting', async () => {
  let time = Date.parse('2026-04-02T22:00:00.000Z');
  let polls = 0;
  const deps = {
    ...dependencies('/repo/worktree'),
    gatePolls: 60,
    gateIntervalMs: 31 * 60_000,
    now: () => new Date(time),
    sleep: async (milliseconds: number) => { time += milliseconds; },
    getQualityGateStatus: async () => {
      polls += 1;
      return { status: 'NOT_READY' as const, conditions: [], readAt: new Date(time).toISOString() };
    },
  } as JobDependencies;
  const result = await waitForGate(deps, input, jobPublish(Date.parse('2026-04-02T22:00:00.000Z')));
  equal(result.passed, false);
  equal(result.status, 'NOT_READY');
  equal(polls, 2);
  equal(time, Date.parse('2026-04-02T22:31:00.000Z'));
});

test('a job gate ERROR stops at once without another poll', async () => {
  let polls = 0;
  const deps = {
    ...dependencies('/repo/worktree'),
    gatePolls: 60,
    getQualityGateStatus: async () => {
      polls += 1;
      return { status: 'ERROR' as const, conditions: [], readAt: '2026-04-02T22:00:00.000Z' };
    },
  } as JobDependencies;
  const result = await waitForGate(deps, input, jobPublish(Date.parse('2026-04-02T22:00:00.000Z')));
  deepEqual(result, { passed: false, status: 'ERROR', readAt: '2026-04-02T22:00:00.000Z' });
  equal(polls, 1);
});

function jobPublish(updatedAt: number) {
  return {
    branch: 'crew/S123', prNumber: '17', createdPullRequest: true, prState: 'open', prUrl: 'https://example.test/pull/17',
    prUpdatedAt: new Date(updatedAt).toISOString(),
  };
}

test('structured tool results and reviewer decisions reject malformed output', async () => {
  const result = { exitCode: 0, summary: 'Fixed.', sessionId: 'session-1' };
  deepEqual(readTirionResult({ toolResults: [{ name: 'run_tirion', ok: true, content: JSON.stringify(result) }] }), result);
  deepEqual(readTirionResult({ toolResults: [{ name: 'run_tirion', ok: true, content: result }] }), result);
  equal(readTirionResult({ content: 'claimed to fix it' }), null);
  deepEqual(readReviewDecision({ approved: true, reason: 'Focused.' }), { approved: true, reason: 'Focused.' });
  equal(readReviewDecision({ approved: true }).approved, false);
  equal(readReviewDecision(null).approved, false);
  deepEqual(readJobResult({ status: 'left_open', issueKey: 'S123', branch: 'crew/S123', reason: 'Gate failed.', prNumber: '17' }), {
    status: 'left_open', issueKey: 'S123', branch: 'crew/S123', reason: 'Gate failed.', prNumber: '17',
  });
  await rejects(async () => readJobResult({ status: 'unknown' }), /no settlement result/);
});

test('the graph contains only the seven specified job steps and skips publish after a failed check', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-check-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const tools = createJobTools({
    config, input, effectsPath: path.join(directory, 'effects.jsonl'),
    record: async () => {},
    deps: dependencies(path.join(directory, 'worktree')) as JobDependencies,
  }, providers);
  const workflow = defineJobWorkflow(tools);
  deepEqual(workflow.nodes.map((node) => node.id), ['input', 'pick', 'fix', 'check', 'publish', 'gate', 'review', 'settle']);
  const execution = await runJob(config, input, {
    checkpointDir: directory, providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), { runTests: async () => false }),
  });
  equal(execution.result.status, 'dropped');
  equal(execution.result.reason, 'Target tests failed.');
  const effects = JSON.parse(`[${(await readFile(path.join(directory, 'effects.jsonl'), 'utf8')).trim().split('\n').join(',')}]`) as EffectRecord[];
  deepEqual(effects.filter((effect) => effect.step !== 'effect').map((effect) => effect.step), ['pick', 'fix', 'check', 'settle']);
});

test('the job check fails and drops changes outside the named file', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-scope-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  setExecFileImplementation((async (_command: string, args: string[]) => {
    deepEqual(args, ['diff', '--cached', '--name-only']);
    return { stdout: 'src/example.ts\nsrc/other.ts\n', stderr: '' };
  }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  const tools = createJobTools({
    config, input, effectsPath: path.join(directory, 'effects.jsonl'), record: async () => {},
    deps: dependencies(path.join(directory, 'worktree')) as JobDependencies,
  }, providers);
  const check = tools.tools.find((tool) => tool.name === 'check');
  ok(check);
  const result = await check.execute(
    { fix: { toolResults: [{ name: 'run_tirion', ok: true, content: { exitCode: 0, summary: 'Fixed.', sessionId: 'session-1' } }] } },
    { sandbox: {}, signal: new AbortController().signal } as unknown as Parameters<typeof check.execute>[1],
  ) as unknown as SettlementFacts['checks'];
  equal(result.passed, false);
  equal(result.testsPassed, true);
  match(result.reason, /Changed files outside the named file: src\/other\.ts/);
  deepEqual(result.extraFiles, ['src/other.ts']);
  equal(settleJob({ ...facts, checks: result }).status, 'dropped');
});

test('writes a complete evidence bundle and readable PR summary with a nightly base', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-evidence-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let body = '';
  const execution = await runJob(config, { ...input, rule: 'typescript:S123', message: 'Remove this duplication.' }, {
    checkpointDir: directory, baseBranch: 'night/2026-04-02',
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '{"approved":true,"reason":"Focused and correct."}'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      openPullRequest: async (branch, _title, prBody, _timeout, base) => { body = prBody; equal(base, 'night/2026-04-02'); equal(branch, 'crew/S123'); return '17'; },
      updatePullRequest: async (_number, _title, prBody) => { body = prBody; },
      getQualityGateStatus: async () => ({ status: 'OK', readAt: '2026-04-02T23:00:00.000Z', conditions: [] }),
    }),
  });
  equal(execution.result.status, 'merged');
  const evidence = JSON.parse(await readFile(path.join(directory, 'evidence', 'S123.json'), 'utf8')) as Record<string, unknown>;
  deepEqual(evidence.issue, { key: 'S123', rule: 'typescript:S123', message: 'Remove this duplication.' });
  deepEqual(evidence.tirion, { sessionId: 'session-1', summary: 'Fixed.' });
  equal(evidence.commitSha, '0123456789abcdef0123456789abcdef01234567');
  deepEqual(evidence.diff, { files: 1, changedLines: 4 });
  deepEqual(evidence.pullRequest, { number: 17, url: 'https://github.com/owner/repo/pull/17', head: 'crew/S123', base: 'night/2026-04-02' });
  deepEqual(evidence.qualityGate, { status: 'OK', readAt: '2026-04-02T23:00:00.000Z' });
  deepEqual(evidence.reviewer, { model: 'reviewer-model', maker: 'Anthropic', decision: 'approved', reason: 'Focused and correct.' });
  deepEqual(evidence.tests, { command: 'npm test', prepareCommand: null, passed: true, detail: 'Local checks passed.' });
  equal(evidence.outcome, 'merged');
  const checkpoints = evidence.checkpoints as Record<string, string>;
  ok(Object.keys(checkpoints).length >= 3, JSON.stringify(checkpoints));
  ok(Object.keys(checkpoints).some((key) => key.startsWith('after_superstep:')));
  ok(Object.keys(checkpoints).some((key) => key.startsWith('finished:')));
  ok(body.includes('after_superstep:'));
  ok(Object.values(checkpoints).every((time) => Number.isFinite(Date.parse(time))));
  ok(body.includes('Tirion session: session-1'));
  ok(body.includes('Focused and correct.'));
  ok(body.includes('person must sign off'));
});

test('a fenced reviewer answer parses once and a malformed answer retries then fails closed', async (context) => {
  const fencedDirectory = await mkdtemp(path.join(tmpdir(), 'night-shift-fenced-review-'));
  context.after(() => rm(fencedDirectory, { recursive: true, force: true }));
  const fenced = await runJob(config, input, {
    checkpointDir: fencedDirectory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '```json\n{"approved":true,"reason":"Focused and correct."}\n```'), provider('crew-reporter')],
    dependencies: dependencies(path.join(fencedDirectory, 'worktree')),
  });
  equal(fenced.result.status, 'merged');

  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-malformed-review-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const answers = ['not JSON', '{"approved":"yes","reason":""}'];
  const reviewer = functionModel({ id: 'crew-reviewer', respond: (_request, { call }) => answers[call - 1] ?? 'unused' });
  let settles = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), reviewer, provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree')),
    onEffect: async (effect) => { if (effect.step === 'settle') settles += 1; },
  });
  equal(reviewer.calls, 2, 'the malformed reviewer answer is retried exactly once');
  equal(execution.result.status, 'left_open');
  equal(execution.result.reason, 'Reviewer rejected: Reviewer answer remained malformed after one retry: Reviewer returned an invalid structured decision.');
  equal(settles, 1, 'the job settles and the night can continue');
  const retryPrompt = reviewer.requests[1]?.messages.at(-1)?.content;
  ok(typeof retryPrompt === 'string' && retryPrompt.includes('raw JSON only'));
  const evidence = JSON.parse(await readFile(path.join(directory, 'evidence', 'S123.json'), 'utf8')) as { reviewer: { decision: string; reason: string } };
  equal(evidence.reviewer.decision, 'rejected');
  ok(evidence.reviewer.reason.includes('after one retry'));
});

test('partial failed-job evidence retains null PR and gate values rather than guessing', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-evidence-failed-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), { runTests: async () => false }),
  });
  equal(execution.result.status, 'dropped');
  const evidence = JSON.parse(await readFile(path.join(directory, 'evidence', 'S123.json'), 'utf8')) as { pullRequest: { number: number | null; url: string | null; base: string }; qualityGate: { status: string | null; readAt: string | null }; tirion: { sessionId: string | null } };
  deepEqual(evidence.pullRequest, { number: null, url: null, head: 'crew/S123', base: evidence.pullRequest.base });
  deepEqual(evidence.qualityGate, { status: null, readAt: null });
  equal(evidence.tirion.sessionId, 'session-1');
});

test('a finished checkpoint resumes only a missing final evidence refresh, at most once', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-evidence-resume-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let failRefresh = true;
  let refreshes = 0;
  let body = '';
  const fakes = dependencies(path.join(directory, 'worktree'), {
    findPullRequest: async () => body === '' ? null : { number: 17, title: 'Fixed', state: 'closed', merged_at: '2026-04-02T23:00:00.000Z', head: { ref: 'crew/S123' }, body },
    updatePullRequest: async (_number, _title, value) => {
      if (failRefresh) throw new Error('crash before evidence refresh');
      refreshes += 1;
      body = value;
    },
  });
  const jobProviders = [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '{"approved":true,"reason":"Focused and correct."}'), provider('crew-reporter')];
  const options = { checkpointDir: directory, providers: jobProviders, dependencies: fakes };
  const interrupted = await runJob(config, input, options);
  equal(interrupted.result.status, 'dropped');
  match(interrupted.result.reason, /crash before evidence refresh/);
  const saved = JSON.parse(await readFile(checkpointPath(input.issueKey, directory), 'utf8')) as JobCheckpoint;
  equal(saved.checkpoint.phase, 'finished');
  failRefresh = false;
  const resumed = await runJob(config, input, options);
  equal(resumed.resumed, true);
  equal(resumed.result.status, 'merged');
  equal(refreshes, 1);
  ok(body.includes('Reviewer: reviewer-model'));
  await runJob(config, input, options);
  equal(refreshes, 1, 'a completed evidence effect must be reconciled without another update');
});

test('an unreadable evidence bundle fails closed instead of replacing observed values', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-evidence-malformed-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'evidence'), { recursive: true });
  await writeFile(path.join(directory, 'evidence', 'S123.json'), '{broken', 'utf8');
  const execution = await runJob(config, input, { checkpointDir: directory, providers });
  equal(execution.result.status, 'dropped');
  match(execution.result.reason, /existing evidence must not be replaced/);
  equal(await readFile(path.join(directory, 'evidence', 'S123.json'), 'utf8'), '{broken');
});

test('a failed nightly refresh drops the job with the transport error and skips worktree creation', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-nightly-refresh-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  let worktrees = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      worktreeExists: async () => false,
      fetchNightlyBranch: async () => { throw new Error('authenticated fetch unavailable'); },
      pruneWorktrees: async () => {},
      addWorktree: async () => { worktrees += 1; },
      createWorktree: async () => { worktrees += 1; },
    }),
  });
  equal(execution.result.status, 'dropped');
  match(execution.result.reason, /authenticated fetch unavailable/);
  equal(worktrees, 0);
});

test('publish is idempotent when the pull request already exists', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-publish-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  let commits = 0;
  let pushes = 0;
  let opens = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '{"approved":false,"reason":"Existing PR needs review."}'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      findPullRequest: async () => '19',
      commit: async () => { commits += 1; }, push: async () => { pushes += 1; }, openPullRequest: async () => { opens += 1; return 'wrong'; },
    }),
  });
  equal(execution.result.prNumber, '19');
  equal(execution.result.status, 'left_open');
  deepEqual([commits, pushes, opens], [0, 0, 0]);
});

test('an already merged pull request finishes without reopening, polling, or merging again', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-merged-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  let mutations = 0;
  let gatePolls = 0;
  let prLookups = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '{"approved":true,"reason":"Already merged."}'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      findPullRequest: async () => { prLookups += 1; return { number: 21, title: 'Merged', state: 'closed', merged_at: '2026-01-01T00:00:00Z', head: { ref: 'crew/S123' } }; },
      openPullRequest: async () => { mutations += 1; return 'unexpected'; },
      commit: async () => { mutations += 1; }, push: async () => { mutations += 1; },
      mergePullRequest: async () => { mutations += 1; },
      getQualityGateStatus: async () => { gatePolls += 1; return false; },
    }),
  });
  equal(execution.result.status, 'merged');
  equal(execution.result.prNumber, '21');
  equal(mutations, 0);
  equal(gatePolls, 0);
  equal(prLookups >= 2, true, 'settlement must recheck the real PR state before merging');
});

test('worktrees are reused or recreated without a fatal leftover, and removed after settlement', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-cleanup-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const worktreeDir = path.join(directory, 'worktree');
  let creates = 0;
  let reattachments = 0;
  let removals = 0;
  let worktreeReady = true;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(worktreeDir, {
      worktreeExists: async () => worktreeReady,
      addWorktree: async () => { throw new Error('leftover worktree must not be added again'); },
      createWorktree: async () => { creates += 1; worktreeReady = true; },
      removeWorktree: async () => { removals += 1; worktreeReady = false; await rm(worktreeDir, { recursive: true, force: true }); },
      pruneWorktrees: async () => { worktreeReady = false; },
      runTests: async () => false,
    }),
  });
  equal(execution.result.status, 'dropped');
  equal(creates, 0, 'an existing worktree is reused');
  equal(removals, 1, 'cleanup runs even when the job is dropped');
  const recovered = await runJob(config, { ...input, runId: 'second-run' }, {
    checkpointDir: path.join(directory, 'recovered'), worktreeDir,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(worktreeDir, {
      worktreeExists: async () => false,
      addWorktree: async () => { reattachments += 1; await mkdir(worktreeDir, { recursive: true }); },
      pruneWorktrees: async () => {},
      createWorktree: async () => { creates += 1; worktreeReady = true; await mkdir(worktreeDir, { recursive: true }); },
      runTests: async () => false,
    }),
  });
  equal(recovered.result.status, 'dropped');
  equal(creates, 0, 'reattaching an existing branch needs no new branch');
  equal(reattachments, 1, 'a missing worktree is reattached rather than treated as fatal');
});

test('publish reuses an existing remote branch and only opens its missing pull request', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-existing-branch-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer', '{"approved":false,"reason":"Needs another pass."}'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      branchExistsOnOrigin: async (...args) => { calls.push({ name: 'branchExistsOnOrigin', args }); return true; },
      commit: async (...args) => { calls.push({ name: 'commit', args }); },
      push: async (...args) => { calls.push({ name: 'push', args }); },
      openPullRequest: async (...args) => { calls.push({ name: 'openPullRequest', args }); return '23'; },
    }),
  });
  equal(execution.result.prNumber, '23');
  deepEqual(calls.map((call) => call.name), ['branchExistsOnOrigin', 'openPullRequest']);
  deepEqual(calls[0]?.args, ['crew/S123', 5000, '/repo']);
});

test('a 422 for a head with no commits ahead drops the job without polling or fabricating a PR', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-empty-publish-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  let gatePolls = 0;
  let merges = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      openPullRequest: async () => { throw new NothingToPublishError('crew/S123', 'master'); },
      getQualityGateStatus: async () => { gatePolls += 1; return true; },
      mergePullRequest: async () => { merges += 1; },
    }),
  });
  equal(execution.result.status, 'dropped');
  match(execution.result.reason, /nothing to publish/);
  equal(execution.result.prNumber, undefined);
  equal(gatePolls, 0);
  equal(merges, 0);
});

test('publish fails closed when remote-branch lookup cannot determine reuse', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-branch-failure-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  let opened = 0;
  const execution = await runJob(config, input, {
    checkpointDir: directory,
    providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
    dependencies: dependencies(path.join(directory, 'worktree'), {
      branchExistsOnOrigin: async () => { throw new Error('remote lookup unavailable'); },
      openPullRequest: async () => { opened += 1; return '17'; },
    }),
  });
  equal(execution.result.status, 'dropped');
  match(execution.result.reason, /remote lookup unavailable/);
  equal(opened, 0);
});

test('effect intents reconcile with real state before repeating an outside effect', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-intent-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const effectsPath = path.join(directory, 'effects.jsonl');
  let sideEffects = 0;
  let reconciliations = 0;
  const first = durableOutsideEffect(effectsPath, input);
  await first('push', async () => { sideEffects += 1; });
  const second = durableOutsideEffect(effectsPath, input);
  await second('push', async () => { sideEffects += 1; }, async () => { reconciliations += 1; });
  equal(sideEffects, 1, 'a completed effect must not be repeated');
  equal(reconciliations, 1, 'a replayed effect must be compared with real state');
  await second('pull_request', async () => { sideEffects += 1; }, async () => { reconciliations += 1; });
  equal(sideEffects, 2, 'a new effect runs once after recording its intent');
  await second('pull_request', async () => { sideEffects += 1; }, async () => { reconciliations += 1; });
  equal(sideEffects, 2, 'the new effect must not execute again on replay');
  const records = (await readFile(effectsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as EffectRecord);
  deepEqual(records.filter((record) => record.detail === 'push').map((record) => record.outcome), ['intent', 'done']);
  deepEqual(records.filter((record) => record.detail === 'pull_request').map((record) => record.outcome), ['intent', 'done']);
});

test('the job worker confines its output to the worktree', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-output-path-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const workerPath = path.resolve('test/fixtures/job-worker.ts');
  await executeWorker(workerPath, directory, 'escape');
  await rejects(readFile(path.join(directory, 'outside.jsonl')), { code: 'ENOENT' });
});

test('the job worker rejects a directory outside the temporary and runs roots', async (context) => {
  const workerPath = path.resolve('test/fixtures/job-worker.ts');
  const error = await executeWorker(workerPath, process.cwd(), 'escape', 1);
  ok(error.includes('system temporary directory'));

  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-symlink-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const escape = path.join(directory, 'escape');
  await symlink(process.cwd(), escape, 'dir');
  const symlinkError = await executeWorker(workerPath, escape, 'escape', 1);
  ok(symlinkError.includes('system temporary directory'));
});

function executeWorker(workerPath: string, directory: string, mode: string, expectedExitCode = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', workerPath, mode], { 
      cwd: process.cwd(), 
      env: { JOB_FIXTURE_DIRECTORY: directory, ...process.env }, 
      stdio: ['ignore', 'ignore', 'pipe'] 
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => code === expectedExitCode ? resolve(stderr) : reject(new Error(`Worker failed (${code}): ${stderr}`)));
  });
}

test('SIGKILL during review resumes from disk without repeating any finished effect', { timeout: 30000 }, async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-sigkill-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const workerPath = path.resolve('test/fixtures/job-worker.ts');
  const first = spawn(process.execPath, ['--import', 'tsx', workerPath], { cwd: process.cwd(), env: { JOB_FIXTURE_DIRECTORY: directory, ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  first.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const marker = path.join(directory, 'review.started');
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const pid = Number(await readFile(marker, 'utf8'));
      strictEqual(pid, first.pid);
      break;
    } catch (error) {
      if (first.exitCode !== null || first.signalCode !== null) throw new Error(`Worker exited before review: ${stderr}`);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try { await readFile(marker, 'utf8'); } catch { throw new Error(`Worker never reached review: ${stderr}`); }
  const saved = JSON.parse(await readFile(checkpointPath(input.issueKey, directory), 'utf8')) as JobCheckpoint;
  deepEqual(saved.checkpoint.completedNodeIds, ['input', 'pick', 'fix', 'check', 'publish', 'gate']);
  equal(saved.checkpoint.nextNodeIds.includes('review'), true);
  const killed = first.kill('SIGKILL');
  equal(killed, true);
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    first.once('error', reject);
    first.once('exit', (code, signal) => resolve({ code, signal }));
  });
  deepEqual(exit, { code: null, signal: 'SIGKILL' });

  const second = spawn(process.execPath, ['--import', 'tsx', workerPath, 'resume'], { cwd: process.cwd(), env: { JOB_FIXTURE_DIRECTORY: directory, ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let resumeError = '';
  second.stderr.on('data', (chunk: Buffer) => { resumeError += chunk.toString(); });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    second.once('error', reject);
    second.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let failure = '';
  try { failure = await readFile(path.join(directory, 'worker-error.json'), 'utf8'); } catch { /* No worker error was recorded. */ }
  deepEqual(result, { code: 0, signal: null }, `Resume failed: ${resumeError}\n${failure}`);
  const calls = (await readFile(path.join(directory, 'calls.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { name: string; args: unknown[] });
  deepEqual(calls.map((call) => call.name).filter((name) => !['getDiffStats', 'findPullRequest'].includes(name)), ['fetchNightlyBranch', 'addWorktree', 'runTirion', 'runTests', 'checkDiffLimits', 'checkChangedFiles', 'getDiff', 'branchExistsOnOrigin', 'commit', 'push', 'openPullRequest', 'getQualityGateStatus', 'mergePullRequest']);
  for (const name of ['fetchNightlyBranch', 'addWorktree', 'runTirion', 'runTests', 'checkDiffLimits', 'checkChangedFiles', 'getDiff', 'commit', 'push', 'openPullRequest', 'mergePullRequest']) {
    equal(calls.filter((call) => call.name === name).length, 1, `${name} must execute exactly once`);
  }
  deepEqual(callArguments(calls.find((call) => call.name === 'addWorktree')!), { 0: 'crew/S123', 1: path.join(directory, 'worktree'), 2: 300000, 3: process.cwd() });
  deepEqual(callArguments(calls.find((call) => call.name === 'mergePullRequest')!), { 0: '17', 1: 300000 });
  const effects = (await readFile(path.join(directory, 'effects.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as EffectRecord);
  deepEqual(effects.filter((effect) => effect.step !== 'effect').map((effect) => effect.step), ['pick', 'fix', 'check', 'publish', 'gate', 'review', 'settle']);
  for (const step of ['pick', 'fix', 'check', 'publish', 'gate', 'settle']) {
    equal(effects.filter((effect) => effect.step === step).length, 1, `${step} must not run twice after SIGKILL`);
  }
  const completed = (await readFile(path.join(directory, 'worktree', 'completed.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { result: { status: string }; resumed: boolean });
  equal(completed[0]?.result.status, 'merged');
  equal(completed[0]?.resumed, true);
  ok(saved.checkpoint.state.toolJournalRunId);
});

test('runJob returns dropped result when workflow fails instead of throwing', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-workflow-fail-'));
  try {
    const execution = await runJob(config, { ...input, issueKey: 'FAIL1' }, {
      checkpointDir: directory,
      providers: [provider('crew-scout'), fixerProvider(), provider('crew-reviewer'), provider('crew-reporter')],
      dependencies: dependencies(path.join(directory, 'worktree'), { runTests: async () => false }),
    });
    equal(execution.result.status, 'dropped');
    ok(execution.result.reason.includes('Job workflow did not finish'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
