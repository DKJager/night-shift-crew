import { deepEqual, equal, ok, rejects } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ModelRequest } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../src/config.js';
import { currentShift, ledgerModelProvider, rankedJobs, resumeNightShift, runNightShift, type CrewOptions } from '../src/crew.js';
import { Nightly, type NightlyDependencies } from '../src/nightly.js';
import type { JobCheckpoint, JobExecution, JobInput, JobOptions } from '../src/job.js';
import type { LedgerEntry } from '../src/report.js';
import type { SonarIssue } from '../src/sonar.js';

const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'sonar-token', sonarProjectKey: 'owner_repo', githubToken: 'github-token', githubOwner: 'owner', githubRepo: 'repo', baseBranch: 'master',
  omegaApiKey: 'model-key', omegaModelEndpoint: 'https://models.example.test/v1', scoutModel: 'scout', fixerModel: 'fixer', reviewerModel: 'reviewer', reporterModel: 'reporter',
  fixerModelMaker: 'OpenAI', reviewerModelMaker: 'Anthropic', prepareTimeoutMs: 5000, maxHours: 1, maxFilesPerChange: 2, maxLinesPerChange: 10,
};
const input: JobInput = { runId: 'old-run', issueKey: 'S1', file: 'src/a.ts', instruction: 'Fix it.' };
const result: JobExecution = { result: { status: 'left_open', issueKey: 'S1', branch: 'crew/S1', reason: 'Gate is not OK.', prNumber: '7' }, resumed: true };
const issue: SonarIssue = { key: 'S1', rule: 'ts:S1', component: 'repo:src/a.ts', project: 'repo', line: 1, message: 'Fix it.', status: 'OPEN', hash: 'x', creationDate: '2026-01-01', updateDate: '2026-01-01' };

type DependencyOverrides = NonNullable<CrewOptions['dependencies']>;

function fakeNightly(directory: string, overrides: Partial<NightlyDependencies> = {}): Nightly {
  const recorded: LedgerEntry[] = [];
  const deps: NightlyDependencies = {
    repositoryDir: directory, localBranchExists: async () => true, createBranch: async () => {},
    branchExistsOnOrigin: async () => true, remoteBranchSha: async () => '0123456789abcdef0123456789abcdef01234567', fetchNightlyBranch: async () => {}, push: async () => {}, findPullRequest: async () => null,
    openPullRequest: async () => '99', updatePullRequest: async () => {},
    getQualityGate: async () => ({ status: 'OK', conditions: [], readAt: '2026-04-02T00:00:00.000Z' }),
    record: async (entry) => { recorded.push({ ...entry, timestamp: '2026-04-02T00:00:00.000Z' }); },
    log: async () => {}, now: () => new Date('2026-04-02T00:00:00.000Z'), ...overrides,
  };
  return new Nightly(config, deps, path.join(directory, 'night-run'));
}

function harness(overrides: DependencyOverrides = {}, directory = '/tmp/night-shift-fake') {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const recorded: LedgerEntry[] = [];
  let time = Date.parse('2026-04-02T00:00:00.000Z');
  const now = () => new Date(time);
  const dependencies: DependencyOverrides = {
    searchIssues: async (...args) => { calls.push({ name: 'searchIssues', args }); return [issue]; },
    listCrewPullRequests: async (...args) => { calls.push({ name: 'listCrewPullRequests', args }); return []; },
    scout: async (...args) => { calls.push({ name: 'scout', args }); return [{ issueKey: 'S2', file: 'src/b.ts', instruction: 'Fix B.' }]; },
    runJob: async (...args) => { calls.push({ name: 'runJob', args }); return { ...result, result: { ...result.result, issueKey: args[1].issueKey } }; },
    now,
    sleep: async (...args) => { calls.push({ name: 'sleep', args }); time += args[0]; },
    rescanIntervalMs: 60_000,
    record: async (...args) => { calls.push({ name: 'record', args }); recorded.push(args[1]); },
    log: async (...args) => { calls.push({ name: 'log', args }); },
    nightly: fakeNightly(directory),
    writeReports: async () => {},
    ...overrides,
  };
  return { calls, recorded, dependencies };
}

async function checkpoint(directory: string, finished = false): Promise<JobCheckpoint> {
  const saved = {
    version: 1, jobId: input.issueKey, input, workflowRunId: 'workflow-1', timestamp: '2026-04-01T23:00:00.000Z',
    checkpoint: {
      id: 'checkpoint-1', phase: finished ? 'finished' : 'after_superstep', superstep: 3, createdAt: '2026-04-01T23:00:00.000Z',
      completedNodeIds: ['input', 'pick', 'fix'], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: finished ? [] : ['check'],
      state: { input: { ...input }, nodes: {} },
    },
    ...(finished ? { result: result.result } : {}),
  } as JobCheckpoint;
  await mkdir(path.join(directory, input.runId), { recursive: true });
  await writeFile(path.join(directory, input.runId, 'S1.checkpoint.json'), JSON.stringify(saved), 'utf8');
  return saved;
}

function options(directory: string, dependencies: DependencyOverrides): CrewOptions {
  return { runId: 'night-run', runsDir: directory, providers: [], dependencies };
}

test('resume is first: an unfinished checkpoint runs before scouting, with exact arguments', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-resume-first-'));
  try {
    const saved = await checkpoint(directory);
    const { calls, dependencies } = harness({
      runJob: async (...args) => {
        calls.push({ name: 'runJob', args });
        if (args[1].issueKey === 'S2') dependencies.now = () => new Date('2026-04-02T01:00:00.000Z');
        return { ...result, result: { ...result.result, issueKey: args[1].issueKey } };
      },
    });
    await runNightShift(config, options(directory, dependencies));
    const work = calls.filter((call) => ['runJob', 'searchIssues', 'scout'].includes(call.name));
    equal(work[0]?.name, 'runJob');
    equal(calls.filter((call) => call.name === 'runJob').length, 2);
    ok(work.findIndex((call) => call.name === 'searchIssues') > work.findIndex((call) => call.name === 'runJob'));
    deepEqual(calls.find((call) => call.name === 'runJob')?.args.slice(0, 2), [config, input]);
    const resume = calls.find((call) => call.name === 'record' && (call.args[1] as LedgerEntry).kind === 'resume');
    deepEqual(resume?.args, ['old-run', { timestamp: '2026-04-02T00:00:00.000Z', kind: 'resume', outcome: 'started', issueKey: 'S1', location: 'S1: check' }]);
    const firstJob = calls.find((call) => call.name === 'runJob')?.args[2] as JobOptions;
    deepEqual(firstJob.checkpointDir, path.join(directory, 'old-run'));
    equal(saved.checkpoint.nextNodeIds[0], 'check');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('finished checkpoints are not repeated and jobs execute one at a time', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-serial-'));
  try {
    await checkpoint(directory, true);
    let active = 0;
    let maxActive = 0;
    const { calls, dependencies } = harness({ runJob: async (...args) => {
      const job = args[1];
      calls.push({ name: 'runJob', args });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      dependencies.now = () => new Date('2026-04-02T01:00:00.000Z');
      return { result: { ...result.result, issueKey: job.issueKey }, resumed: false };
    } });
    await runNightShift(config, options(directory, dependencies));
    equal(calls.filter((call) => call.name === 'runJob').length, 1);
    equal(maxActive, 1);
    const state = JSON.parse(await readFile(path.join(directory, 'current.json'), 'utf8')) as { runId: string; status: string };
    deepEqual(state, { runId: 'night-run', startedAt: '2026-04-02T00:00:00.000Z', status: 'finished', updatedAt: '2026-04-02T01:00:00.000Z', nightlyBranch: 'night/2026-04-02' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an empty scout list sleeps and rescans until the shift deadline', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-rescan-'));
  try {
    let time = Date.parse('2026-04-02T00:00:00.000Z');
    let scans = 0;
    const { calls, dependencies } = harness({
      now: () => new Date(time),
      searchIssues: async () => [],
      scout: async () => { scans += 1; return []; },
      sleep: async (...args) => { calls.push({ name: 'sleep', args }); time += args[0]; },
    });
    await runNightShift(config, options(directory, dependencies));
    equal(scans, 60);
    deepEqual(calls.filter((call) => call.name === 'sleep').map((call) => call.args), Array.from({ length: 60 }, () => [60_000]));
    equal(calls.some((call) => call.name === 'runJob'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('resume-only runs recovery before finishing, never scouts, and writes timestamped ledger entries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-resume-only-'));
  try {
    await checkpoint(directory);
    const { calls, dependencies } = harness();
    delete dependencies.record;
    await resumeNightShift(config, options(directory, dependencies));
    deepEqual(calls.filter((call) => ['runJob', 'searchIssues', 'scout'].includes(call.name)).map((call) => call.name), ['runJob']);
    const entries = (await readFile(path.join(directory, 'old-run', 'ledger.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as LedgerEntry);
    deepEqual(entries.map((entry) => [entry.kind, entry.outcome]), [['resume', 'started'], ['job', 'tried'], ['job', 'left_open'], ['resume', 'finished']]);
    ok(entries.every((entry) => entry.timestamp === '2026-04-02T00:00:00.000Z'));
    deepEqual(await currentShift(options(directory, dependencies)), { runId: 'night-run', startedAt: '2026-04-02T00:00:00.000Z', status: 'finished', updatedAt: '2026-04-02T00:00:00.000Z', nightlyBranch: 'night/2026-04-02' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('job failures are now recorded as dropped jobs and the shift continues', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-failure-'));
  try {
    let jobAttempts = 0;
    const { calls, recorded, dependencies } = harness({ 
      searchIssues: async () => [
        issue,
        { ...issue, key: 'S2', rule: 'ts:S2', component: 'repo:src/b.ts' },
      ],
      scout: async () => [
        { issueKey: 'S1', file: 'src/a.ts', instruction: 'Fix A.' },
        { issueKey: 'S2', file: 'src/b.ts', instruction: 'Fix B.' },
      ],
      runJob: async (...args) => {
        calls.push({ name: 'runJob', args });
        jobAttempts++;
        dependencies.now = () => new Date('2026-04-02T01:00:00.000Z');
        if (jobAttempts === 1) {
          return { result: { status: 'dropped' as const, issueKey: 'S1', branch: 'crew/S1', reason: 'worker unavailable' }, resumed: false };
        }
        return { ...result, result: { ...result.result, issueKey: 'S2' }, resumed: false };
      }
    }, directory);
    await runNightShift(config, options(directory, dependencies));
    equal(calls.filter((call) => call.name === 'runJob').length, 2, 'Two jobs were attempted');
    equal(recorded.some((entry) => entry.kind === 'job' && entry.outcome === 'dropped' && entry.reason === 'worker unavailable'), true, 'First job was dropped due to worker unavailable');
    equal(recorded.some((entry) => entry.kind === 'job' && entry.outcome === 'left_open' && entry.issueKey === 'S2'), true, 'Second job completed and was left open');
    equal((await currentShift(options(directory, dependencies)))?.status, 'finished', 'Shift finished successfully despite a dropped job');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('new jobs use the nightly base and a failed nightly condition prevents scouting', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-nightly-budget-'));
  try {
    const first = harness({ sleep: async () => { throw new Error('stop after one rescan'); } }, directory);
    await rejects(runNightShift(config, options(directory, first.dependencies)), /stop after one rescan/);
    const jobOptions = first.calls.find((call) => call.name === 'runJob')?.args[2] as JobOptions;
    equal(jobOptions.baseBranch, 'night/2026-04-02');
    const stoppedDirectory = await mkdtemp(path.join(tmpdir(), 'crew-nightly-stopped-'));
    try {
      const stopped = harness({ nightly: fakeNightly(stoppedDirectory, { getQualityGate: async () => ({ status: 'ERROR', readAt: '2026-04-02T00:00:00.000Z', conditions: [{ metricKey: 'new_coverage', status: 'ERROR', comparator: 'LT', errorThreshold: '80', actualValue: '70' }] }), findPullRequest: async () => ({ number: 99, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' } }) }) }, stoppedDirectory);
      await stopped.dependencies.nightly?.publish();
      await runNightShift(config, options(stoppedDirectory, stopped.dependencies));
      equal(stopped.calls.some((call) => call.name === 'scout' || call.name === 'runJob'), false);
    } finally { await rm(stoppedDirectory, { recursive: true, force: true }); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a malformed-review rejection leaves the job open and the night continues', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-malformed-review-'));
  try {
    const attempted: string[] = [];
    const { dependencies } = harness({
      scout: async () => [
        { issueKey: 'S1', file: 'src/a.ts', instruction: 'Fix A.' },
        { issueKey: 'S2', file: 'src/b.ts', instruction: 'Fix B.' },
      ],
      runJob: async (_config, job) => {
        attempted.push(job.issueKey);
        if (job.issueKey === 'S2') dependencies.now = () => new Date('2026-04-02T01:00:00.000Z');
        return {
          result: {
            status: 'left_open', issueKey: job.issueKey, branch: `crew/${job.issueKey}`, prNumber: '17',
            reason: 'Reviewer rejected: Reviewer answer remained malformed after one retry: Model answer does not contain valid JSON.',
          },
          resumed: false,
        };
      },
    }, directory);
    await runNightShift(config, options(directory, dependencies));
    deepEqual(attempted, ['S1', 'S2']);
    equal((await currentShift(options(directory, dependencies)))?.status, 'finished');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('scan skips open and merged crew pull requests and an already-attempted scout result cannot loop', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-existing-prs-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const issues = [1, 2, 3].map((number) => ({ ...issue, key: `S${number}`, component: `repo:src/s${number}.ts` }));
  const { calls, dependencies } = harness({
    searchIssues: async () => issues,
    listCrewPullRequests: async () => [
      { number: 1, title: 'Open', state: 'open', merged_at: null, head: { ref: 'crew/S1' } },
      { number: 2, title: 'Merged', state: 'closed', merged_at: '2026-04-01T00:00:00Z', head: { ref: 'crew/S2' } },
      { number: 3, title: 'Dropped', state: 'closed', merged_at: null, head: { ref: 'crew/S3' } },
    ],
    scout: async (available, attempted) => {
      deepEqual(available.map((candidate) => candidate.key), ['S3']);
      deepEqual([...attempted].sort(), ['S1', 'S2']);
      dependencies.now = () => new Date('2026-04-02T01:00:00.000Z');
      return [{ issueKey: 'S2', file: 'src/s2.ts', instruction: 'Fix S2 again.' }];
    },
    runJob: async () => { throw new Error('An existing crew pull request must not run again.'); },
  }, directory);
  await runNightShift(config, options(directory, dependencies));
  equal(calls.some((call) => call.name === 'runJob'), false);
  const outcomes = calls.filter((call) => call.name === 'log').map((call) => String(call.args[3]));
  equal(outcomes.includes('skipped 2 with an existing crew pull request'), true);
  equal(outcomes.some((outcome) => outcome === 'Selected 0 jobs (0 skipped as already tried) from 3 issues.'), true);
  const persisted = JSON.parse(await readFile(path.join(directory, 'night-run', 'attempted-jobs.json'), 'utf8')) as { attemptedJobs: string[] };
  deepEqual(persisted.attemptedJobs.sort(), ['S1', 'S2']);
});

test('the scout parser accepts one fence and fails closed on prose around a fence', () => {
  const issues = [issue, { ...issue, key: 'S2', component: 'repo:src/b.ts' }];
  const fenced = '```json\n{"ranked":[{"issueKey":"S2","reason":"Small."}]}\n```';
  deepEqual(rankedJobs(issues, fenced).map((job) => job.issueKey), ['S2', 'S1']);
  deepEqual(rankedJobs(issues, `Here is my ranking:\n${fenced}`).map((job) => job.issueKey), ['S1', 'S2']);
});

test('model usage is recorded from provider responses, never estimated', async () => {
  const base = functionModel({ id: 'crew-scout', respond: () => ({ content: 'ranked', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }) });
  const recorded: LedgerEntry[] = [];
  const wrapped = ledgerModelProvider(base, 'run', 'S1', async (_run, entry) => { recorded.push({ ...entry, timestamp: '2026-04-02T00:00:00.000Z' }); });
  const request: ModelRequest = {
    agent: { id: 'scout', name: 'Scout', instructions: 'Rank safe issues.', model: 'crew-scout' },
    messages: [], tools: [], modalities: ['text'],
  };
  const response = await wrapped.generate(request);
  equal(response.usage?.totalTokens, 15);
  deepEqual(recorded, [{ timestamp: '2026-04-02T00:00:00.000Z', kind: 'tokens', outcome: 'reported', issueKey: 'S1', tokens: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }]);
  ok(recorded[0]);
});
