import { deepEqual, equal, ok } from 'node:assert';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Nightly, type NightlyDependencies } from '../src/nightly.js';
import { branchExistsOnOrigin, createBranch, createWorktree, fetchNightlyBranch, localBranchExists, push, remoteBranchSha } from '../src/git.js';
import { generateHtmlReport, generateMarkdownReport, type LedgerEntry } from '../src/report.js';

const execFile = promisify(execFileCallback);
const config = { githubRepo: 'repo', githubOwner: 'owner', baseBranch: 'master' } as Config;

async function harness(overrides: Partial<NightlyDependencies> = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-nightly-'));
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const entries: Array<Omit<LedgerEntry, 'timestamp'>> = [];
  const record = (name: string, args: unknown[]): void => { calls.push({ name, args }); };
  const dependencies: NightlyDependencies = {
    repositoryDir: '/repo',
    localBranchExists: async (...args) => { record('localBranchExists', args); return false; },
    createBranch: async (...args) => { record('createBranch', args); },
    branchExistsOnOrigin: async (...args) => { record('branchExistsOnOrigin', args); return false; },
    remoteBranchSha: async (...args) => { record('remoteBranchSha', args); return '0123456789abcdef0123456789abcdef01234567'; },
    fetchNightlyBranch: async (...args) => { record('fetchNightlyBranch', args); },
    push: async (...args) => { record('push', args); },
    findPullRequest: async (...args) => { record('findPullRequest', args); return null; },
    openPullRequest: async (...args) => { record('openPullRequest', args); return '41'; },
    updatePullRequest: async (...args) => { record('updatePullRequest', args); },
    getQualityGate: async (...args) => { record('getQualityGate', args); return { status: 'OK', conditions: [], readAt: '2026-04-02T00:00:00.000Z' }; },
    record: async (entry) => { entries.push(entry); },
    log: async (...args) => { record('log', args); },
    now: () => new Date('2026-04-02T23:00:00.000Z'),
    ...overrides,
  };
  const nightly = new Nightly(config, dependencies, directory);
  return { directory, nightly, calls, entries, dependencies };
}

test('nightly branch comes from BASE_BRANCH and the one human-sign-off PR targets it', async (context) => {
  const { directory, nightly, calls } = await harness();
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.prepare();
  deepEqual(calls.find((call) => call.name === 'createBranch')?.args, ['night/2026-04-02', 'master', 30000, '/repo']);
  await nightly.accepted('S1');
  await nightly.publish();
  const opened = calls.find((call) => call.name === 'openPullRequest');
  equal(opened?.args[0], 'night/2026-04-02');
  equal(opened?.args[4], 'master');
  ok(String(opened?.args[2]).includes('Human sign-off required'));
  ok(String(opened?.args[2]).includes('S1'));
  await nightly.accepted('S1');
  await nightly.accepted('S2');
  await nightly.accepted('S3');
  equal(calls.filter((call) => call.name === 'openPullRequest').length, 1);
});

test('restart reuses the nightly branch and updates the same PR after three accepted fixes', async (context) => {
  const { directory, nightly, calls } = await harness({
    branchExistsOnOrigin: async () => true,
    findPullRequest: async () => ({ number: 41, title: 'Night shift', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, body: 'old evidence', html_url: 'https://example.test/pr/41' }),
  });
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.prepare();
  await nightly.accepted('S1');
  await nightly.accepted('S2');
  await nightly.accepted('S3');
  equal(calls.some((call) => call.name === 'createBranch'), false);
  equal(calls.some((call) => call.name === 'push'), false);
  equal(calls.some((call) => call.name === 'openPullRequest'), false);
  deepEqual(calls.find((call) => call.name === 'updatePullRequest')?.args.slice(0, 1), ['41']);
  equal(nightly.snapshot.prNumber, '41');
});

test('nightly publication failures are logged and retried on the next accepted merge', async (context) => {
  let openAttempts = 0;
  const { directory, nightly, calls, entries } = await harness({
    openPullRequest: async (...args) => {
      calls.push({ name: 'openPullRequest', args });
      openAttempts += 1;
      if (openAttempts === 1) throw new Error('422 Validation Failed; errors: no commits');
      return '52';
    },
  });
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.accepted('S1');
  await nightly.publish();
  equal(nightly.snapshot.prNumber, null);
  equal(entries.some((entry) => entry.kind === 'nightly' && entry.outcome === 'publish_failed' && entry.reason?.includes('retried at the next merge')), true);
  await nightly.accepted('S2');
  equal(openAttempts, 2, 'the next accepted merge retries a failed publication');
  equal(nightly.snapshot.prNumber, '52');
  equal(nightly.snapshot.publishedAcceptedFixes, 2);
});

test('nightly pull-request update failures do not escape and are retried on the next merge', async (context) => {
  let updates = 0;
  const { directory, nightly, entries } = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, body: 'old evidence' }),
    updatePullRequest: async () => { updates += 1; if (updates === 1) throw new Error('GitHub API error: 422 Validation Failed'); },
  });
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.accepted('S1');
  await nightly.publish();
  await nightly.accepted('S2');
  equal(updates, 2);
  equal(nightly.snapshot.publishedAcceptedFixes, 2);
  equal(entries.some((entry) => entry.kind === 'nightly' && entry.outcome === 'publish_failed' && entry.reason?.includes('update')), true);
});

test('a nightly PR lookup failure is logged and retried on the next accepted merge', async (context) => {
  let lookups = 0;
  const { directory, nightly, entries } = await harness({
    findPullRequest: async () => { lookups += 1; if (lookups === 1) throw new Error('GitHub temporarily unavailable'); return null; },
  });
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.accepted('S1');
  await nightly.publish();
  await nightly.accepted('S2');
  equal(lookups, 2);
  equal(nightly.snapshot.prNumber, '41');
  equal(entries.some((entry) => entry.kind === 'nightly' && entry.outcome === 'publish_failed' && entry.reason?.includes('look up')), true);
});

test('restoring accepted fixes never publishes before pending jobs resume', async (context) => {
  const { directory, nightly, calls } = await harness();
  context.after(() => rm(directory, { recursive: true, force: true }));
  const entries = [1, 2, 3].map((number) => ({ kind: 'job', outcome: 'merged', issueKey: `S${number}`, timestamp: '2026-04-02T23:00:00.000Z' }) as LedgerEntry);
  await nightly.restoreAccepted(entries);
  await nightly.restoreAccepted(entries);
  equal(nightly.snapshot.acceptedFixes, 3);
  equal(calls.some((call) => call.name === 'openPullRequest' || call.name === 'updatePullRequest'), false);
});

test('a recorded publication failure is retried after resume on the next accepted merge', async (context) => {
  const { directory, nightly } = await harness();
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.restoreAccepted([
    { timestamp: '2026-04-02T23:00:00.000Z', kind: 'job', outcome: 'merged', issueKey: 'S1' },
    { timestamp: '2026-04-02T23:01:00.000Z', kind: 'nightly', outcome: 'publish_failed', reason: 'Could not open the nightly pull request.' },
  ]);
  await nightly.accepted('S2');
  equal(nightly.snapshot.prNumber, '41');
});

test('an existing PR is adopted before its gate is checked and an empty shift opens nothing', async (context) => {
  const adopted = await harness({
    branchExistsOnOrigin: async () => true,
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, html_url: 'https://example.test/pr/41' }),
  });
  context.after(() => rm(adopted.directory, { recursive: true, force: true }));
  await adopted.nightly.prepare();
  equal(adopted.nightly.snapshot.prNumber, '41');
  equal(await adopted.nightly.budget(), true);
  equal(adopted.calls.some((call) => call.name === 'getQualityGate' && call.args[1] === '41'), true);
  const empty = await harness();
  context.after(() => rm(empty.directory, { recursive: true, force: true }));
  await empty.nightly.publish();
  equal(empty.calls.some((call) => call.name === 'openPullRequest'), false);
});

test('REAL git on master: base movement is recorded and reported without rebasing or force-pushing', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-master-'));
  const repositoryDir = path.join(directory, 'repository');
  const remoteDir = path.join(directory, 'remote.git');
  const runDirectory = path.join(directory, 'run');
  context.after(async () => rm(directory, { recursive: true, force: true }));
  await mkdir(repositoryDir, { recursive: true });
  await execFile('git', ['init', '--quiet', '--initial-branch=master'], { cwd: repositoryDir });
  await execFile('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repositoryDir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: repositoryDir });
  await writeFile(path.join(repositoryDir, 'README.md'), 'initial\n');
  await execFile('git', ['add', 'README.md'], { cwd: repositoryDir });
  await execFile('git', ['commit', '--quiet', '-m', 'initial'], { cwd: repositoryDir });
  // A shared bare clone is a real Git remote even on hosts that reject receive-pack's
  // cross-directory hard-link migration. No production Git behavior is replaced.
  await execFile('git', ['clone', '--quiet', '--shared', '--bare', repositoryDir, remoteDir]);
  await execFile('git', ['remote', 'add', 'origin', remoteDir], { cwd: repositoryDir });
  await execFile('git', ['push', '--quiet', '-u', 'origin', 'master'], { cwd: repositoryDir });

  const entries: Array<Omit<LedgerEntry, 'timestamp'>> = [];
  const opened: unknown[][] = [];
  const nightly = new Nightly(config, {
    repositoryDir,
    localBranchExists, createBranch, branchExistsOnOrigin, remoteBranchSha, fetchNightlyBranch, push,
    findPullRequest: async () => null,
    openPullRequest: async (...args) => { opened.push(args); return '44'; },
    updatePullRequest: async () => {},
    getQualityGate: async () => ({ status: 'OK', conditions: [], readAt: '2026-04-02T00:00:00.000Z' }),
    record: async (entry) => { entries.push(entry); },
    log: async () => {},
    now: () => new Date('2026-04-02T23:00:00.000Z'),
  }, runDirectory);
  await nightly.prepare();
  equal(nightly.snapshot.branch, 'night/2026-04-02');
  const initialSha = nightly.snapshot.baseBranchSha;
  ok(initialSha);
  equal((await execFile('git', ['rev-parse', 'night/2026-04-02'], { cwd: remoteDir })).stdout.trim(), initialSha);
  await writeFile(path.join(repositoryDir, 'README.md'), 'base moved\n');
  await execFile('git', ['add', 'README.md'], { cwd: repositoryDir });
  await execFile('git', ['commit', '--quiet', '-m', 'advance master'], { cwd: repositoryDir });
  await execFile('git', ['push', '--quiet', 'origin', 'master'], { cwd: repositoryDir });
  const movedSha = (await execFile('git', ['rev-parse', 'master'], { cwd: repositoryDir })).stdout.trim();
  await nightly.accepted('S1');
  await nightly.publish();
  equal(opened[0]?.[4], 'master');
  ok(nightly.snapshot.baseBranchMovement?.includes(`${initialSha} to ${movedSha}`));
  ok(nightly.snapshot.baseBranchMovement?.includes('No rebase or force-push was performed.'));
  equal((await execFile('git', ['ls-remote', 'origin', 'refs/heads/master'], { cwd: repositoryDir })).stdout.startsWith(movedSha), true);
  equal((await execFile('git', ['rev-parse', 'night/2026-04-02'], { cwd: repositoryDir })).stdout.trim(), initialSha);
  const reportEntries: LedgerEntry[] = [
    { kind: 'shift', outcome: 'started', timestamp: '2026-04-02T22:00:00.000Z' },
    ...entries.map((entry) => ({ ...entry, timestamp: '2026-04-02T23:00:00.000Z' })),
    { kind: 'shift', outcome: 'finished', timestamp: '2026-04-03T00:00:00.000Z' },
  ];
  const markdown = await generateMarkdownReport(reportEntries);
  const html = await generateHtmlReport(reportEntries);
  for (const report of [markdown, html]) {
    ok(report.includes(`Base branch master moved during the shift: ${initialSha} to ${movedSha}`));
    ok(report.includes('No rebase or force-push was performed.'));
  }
});

test('fresh clone fetches a newly created nightly branch before creating a worktree from origin', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-fresh-nightly-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const seedDir = path.join(directory, 'seed');
  const remoteDir = path.join(directory, 'remote.git');
  const cloneDir = path.join(directory, 'clone');
  const worktreeDir = path.join(directory, 'worktree');
  const branch = 'night/2026-12-21';
  await mkdir(seedDir, { recursive: true });
  await execFile('git', ['init', '--quiet', '--initial-branch=master'], { cwd: seedDir });
  await execFile('git', ['config', 'user.email', 'test@example.invalid'], { cwd: seedDir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: seedDir });
  await writeFile(path.join(seedDir, 'README.md'), 'initial\n');
  await execFile('git', ['add', 'README.md'], { cwd: seedDir });
  await execFile('git', ['commit', '--quiet', '-m', 'initial'], { cwd: seedDir });
  await execFile('git', ['clone', '--quiet', '--shared', '--bare', seedDir, remoteDir]);
  await execFile('git', ['clone', '--quiet', remoteDir, cloneDir]);
  deepEqual((await execFile('git', ['for-each-ref', '--format=%(refname)', 'refs/heads'], { cwd: remoteDir })).stdout.trim(), 'refs/heads/master');

  const nightly = new Nightly({ ...config, baseBranch: 'master' }, {
    repositoryDir: cloneDir,
    localBranchExists, createBranch, branchExistsOnOrigin, remoteBranchSha, fetchNightlyBranch, push,
    findPullRequest: async () => null,
    openPullRequest: async () => '1',
    updatePullRequest: async () => {},
    getQualityGate: async () => ({ status: 'OK', conditions: [], readAt: '2026-12-21T00:00:00.000Z' }),
    record: async () => {}, log: async () => {},
    now: () => new Date('2026-12-21T00:00:00.000Z'),
  }, path.join(directory, 'run'));
  await nightly.prepare();
  equal(nightly.branch, branch);
  const remoteSha = (await execFile('git', ['rev-parse', `refs/heads/${branch}`], { cwd: remoteDir })).stdout.trim();
  equal((await execFile('git', ['rev-parse', `refs/remotes/origin/${branch}`], { cwd: cloneDir })).stdout.trim(), remoteSha);
  await createWorktree('crew/S123', worktreeDir, `origin/${branch}`, 30_000, cloneDir);
  equal((await execFile('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir })).stdout.trim(), remoteSha);
});

test('a nightly setup refresh failure is logged without stopping later per-job retries', async (context) => {
  const { directory, nightly, entries } = await harness({
    branchExistsOnOrigin: async () => true,
    fetchNightlyBranch: async () => { throw new Error('authenticated transport unavailable'); },
  });
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.prepare();
  equal(nightly.snapshot.budgetStopReason, null);
  ok(entries.some((entry) => entry.kind === 'nightly' && entry.outcome === 'refresh_failed' && entry.reason?.includes('authenticated transport unavailable')));
});

test('NOT_READY and an empty nightly gate wait, then re-check and keep working when OK', async (context) => {
  let time = Date.parse('2026-04-02T23:00:00.000Z');
  let gate: 'NOT_READY' | 'OK' = 'NOT_READY';
  let polls = 0;
  const pending = await harness({
    now: () => new Date(time),
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, updated_at: '2026-04-02T22:45:00.000Z' }),
    getQualityGate: async () => { polls += 1; return { status: gate, conditions: [], readAt: new Date(time).toISOString() }; },
  });
  context.after(() => rm(pending.directory, { recursive: true, force: true }));
  await pending.nightly.prepare();
  equal(pending.nightly.snapshot.prUpdatedAt, '2026-04-02T22:45:00.000Z');
  equal(await pending.nightly.budget(), true);
  equal(pending.entries.at(-1)?.kind, 'quality_budget');
  equal(pending.entries.at(-1)?.outcome, 'waiting');
  time += 10 * 60_000;
  gate = 'OK';
  equal(await pending.nightly.budget(), true);
  equal(polls, 2, 'each call re-checks the real gate');
  equal(pending.entries.some((entry) => entry.outcome === 'stopped'), false);
});

test('a not-ready nightly gate without conditions waits', async (context) => {
  const pending = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' } }),
    getQualityGate: async () => ({ status: 'NOT_READY', conditions: [], readAt: '2026-04-02T23:00:00.000Z' }),
  });
  context.after(() => rm(pending.directory, { recursive: true, force: true }));
  await pending.nightly.prepare();
  equal(await pending.nightly.budget(), true);
  equal(pending.entries.at(-1)?.outcome, 'waiting');
  equal(pending.nightly.snapshot.budgetStopReason, null);
});

test('ERROR with no conditions still stops the nightly budget immediately', async (context) => {
  const failing = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' } }),
    getQualityGate: async () => ({ status: 'ERROR', conditions: [], readAt: '2026-04-02T23:00:00.000Z' }),
  });
  context.after(() => rm(failing.directory, { recursive: true, force: true }));
  await failing.nightly.prepare();
  equal(await failing.nightly.budget(), false);
  ok(failing.nightly.snapshot.budgetStopReason?.includes('gate ERROR'));
});

test('NOT_READY for 31 minutes after the nightly PR update stops with a clear reason', async (context) => {
  let time = Date.parse('2026-04-02T23:00:00.000Z');
  const pending = await harness({
    now: () => new Date(time),
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' } }),
    getQualityGate: async () => ({ status: 'NOT_READY', conditions: [], readAt: new Date(time).toISOString() }),
  });
  context.after(() => rm(pending.directory, { recursive: true, force: true }));
  await pending.nightly.prepare();
  equal(await pending.nightly.budget(), true);
  time += 31 * 60_000;
  equal(await pending.nightly.budget(), false);
  ok(pending.nightly.snapshot.budgetStopReason?.includes('NOT_READY'));
  ok(pending.nightly.snapshot.budgetStopReason?.includes('30 minutes'));
  ok(pending.nightly.snapshot.budgetStopReason?.includes('last updated'));
  equal(pending.entries.filter((entry) => entry.kind === 'quality_budget' && entry.outcome === 'stopped').length, 1);
});

test('ERROR stops the nightly quality budget at once', async (context) => {
  let polls = 0;
  const failing = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' } }),
    getQualityGate: async () => { polls += 1; return { status: 'ERROR', conditions: [{ metricKey: 'new_reliability_rating', status: 'ERROR', comparator: 'GT', errorThreshold: '1', actualValue: '3' }], readAt: '2026-04-02T23:00:00.000Z' }; },
  });
  context.after(() => rm(failing.directory, { recursive: true, force: true }));
  await failing.nightly.prepare();
  equal(await failing.nightly.budget(), false);
  equal(polls, 1);
  ok(failing.nightly.snapshot.budgetStopReason?.includes('gate ERROR'));
  ok(failing.nightly.snapshot.budgetStopReason?.includes('new_reliability_rating=ERROR'));
});

test('quality budget stops on any non-OK nightly gate condition before another job', async (context) => {
  const pending = await harness();
  context.after(() => rm(pending.directory, { recursive: true, force: true }));
  equal(await pending.nightly.budget(), true);
  equal(pending.calls.some((call) => call.name === 'getQualityGate'), false, 'A not-yet-open nightly PR has no gate to poll.');
  const failing = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, body: null }),
    getQualityGate: async () => ({ status: 'ERROR', readAt: '2026-04-02T23:30:00.000Z', conditions: [{ metricKey: 'new_coverage', status: 'ERROR', comparator: 'LT', errorThreshold: '80', actualValue: '75' }] }),
  });
  context.after(() => rm(failing.directory, { recursive: true, force: true }));
  await failing.nightly.prepare();
  await failing.nightly.accepted('S1');
  await failing.nightly.publish();
  equal(await failing.nightly.budget(), false);
  equal(await failing.nightly.budget(), false);
  equal(failing.entries.filter((entry) => entry.kind === 'quality_budget' && entry.outcome === 'stopped').length, 1);
  ok(failing.entries.some((entry) => entry.kind === 'quality_budget' && entry.reason?.includes('new_coverage=ERROR')));
  ok(failing.entries.some((entry) => entry.kind === 'gate' && entry.location === 'nightly'));
});
