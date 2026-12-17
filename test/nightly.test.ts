import { deepEqual, equal, ok } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Nightly, type NightlyDependencies } from '../src/nightly.js';
import type { LedgerEntry } from '../src/report.js';

const config = { githubRepo: 'repo', githubOwner: 'owner' } as Config;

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

test('nightly branch comes from main and the one human-sign-off PR targets main', async (context) => {
  const { directory, nightly, calls } = await harness();
  context.after(() => rm(directory, { recursive: true, force: true }));
  await nightly.prepare();
  deepEqual(calls.find((call) => call.name === 'createBranch')?.args, ['night/2026-04-02', 'main', 30000, '/repo']);
  await nightly.accepted('S1');
  await nightly.publish();
  const opened = calls.find((call) => call.name === 'openPullRequest');
  equal(opened?.args[0], 'night/2026-04-02');
  equal(opened?.args[4], 'main');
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

test('restoring accepted fixes never publishes before pending jobs resume', async (context) => {
  const { directory, nightly, calls } = await harness();
  context.after(() => rm(directory, { recursive: true, force: true }));
  const entries = [1, 2, 3].map((number) => ({ kind: 'job', outcome: 'merged', issueKey: `S${number}`, timestamp: '2026-04-02T23:00:00.000Z' }) as LedgerEntry);
  await nightly.restoreAccepted(entries);
  await nightly.restoreAccepted(entries);
  equal(nightly.snapshot.acceptedFixes, 3);
  equal(calls.some((call) => call.name === 'openPullRequest' || call.name === 'updatePullRequest'), false);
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

test('quality budget stops on any non-OK nightly gate condition before another job', async (context) => {
  const pending = await harness();
  context.after(() => rm(pending.directory, { recursive: true, force: true }));
  equal(await pending.nightly.budget(), true);
  equal(pending.calls.some((call) => call.name === 'getQualityGate'), false, 'A not-yet-open nightly PR has no gate to poll.');
  const failing = await harness({
    findPullRequest: async () => ({ number: 41, title: 'Night', state: 'open', merged_at: null, head: { ref: 'night/2026-04-02' }, body: null }),
    getQualityGate: async () => ({ status: 'OK', readAt: '2026-04-02T23:30:00.000Z', conditions: [{ metricKey: 'new_coverage', status: 'ERROR', comparator: 'LT', errorThreshold: '80', actualValue: '75' }] }),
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
