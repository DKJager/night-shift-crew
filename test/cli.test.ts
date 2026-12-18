import { deepEqual, equal, rejects } from 'node:assert';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { runCli, type CliDependencies } from '../src/cli.js';
import type { ShiftState } from '../src/crew.js';

const config = { githubRepo: 'project' } as Config;
const state: ShiftState = { runId: 'run-1', startedAt: '2026-04-02T00:00:00.000Z', updatedAt: '2026-04-02T00:00:00.000Z', status: 'finished' };

function harness(overrides: Partial<CliDependencies> = {}) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const dependencies: Partial<CliDependencies> = {
    loadConfig: () => { calls.push({ name: 'loadConfig', args: [] }); return config; },
    start: async (...args) => { calls.push({ name: 'start', args }); },
    resume: async (...args) => { calls.push({ name: 'resume', args }); },
    currentShift: async () => { calls.push({ name: 'currentShift', args: [] }); return state; },
    writeReports: async (...args) => {
      calls.push({ name: 'writeReports', args });
      return { markdownPath: '/tmp/morning-report.md', htmlPath: '/tmp/morning-report.html', data: {} as never };
    },
    ...overrides,
  };
  return { calls, dependencies };
}

test('start and resume load config and invoke only the selected command', async () => {
  const started = harness();
  equal(await runCli(['start'], started.dependencies), 'Finished night shift run-1.');
  deepEqual(started.calls.map((call) => call.name), ['loadConfig', 'start', 'currentShift']);
  deepEqual(started.calls[1]?.args, [config]);

  const resumed = harness();
  equal(await runCli(['resume'], resumed.dependencies), 'Resumed night shift run-1.');
  deepEqual(resumed.calls.map((call) => call.name), ['loadConfig', 'resume', 'currentShift']);
  deepEqual(resumed.calls[1]?.args, [config]);
});

test('status does not require credentials and reports a missing shift', async () => {
  const present = harness();
  equal(await runCli(['status'], present.dependencies), JSON.stringify(state, null, 2));
  deepEqual(present.calls.map((call) => call.name), ['currentShift']);

  const absent = harness({ currentShift: async () => null });
  equal(await runCli(['status'], absent.dependencies), 'No night shift has been recorded.');
});

test('report uses an explicit run or the current run and does not load credentials', async () => {
  const explicit = harness();
  equal(await runCli(['report', 'chosen-run'], explicit.dependencies), 'Morning report written:\n/tmp/morning-report.md\n/tmp/morning-report.html');
  deepEqual(explicit.calls, [{ name: 'writeReports', args: ['chosen-run'] }]);

  const current = harness();
  await runCli(['report'], current.dependencies);
  deepEqual(current.calls, [{ name: 'currentShift', args: [] }, { name: 'writeReports', args: ['run-1'] }]);

  const absent = harness({ currentShift: async () => null });
  await rejects(runCli(['report'], absent.dependencies), /No run to report/);
  equal(absent.calls.some((call) => call.name === 'writeReports'), false);

  const traversal = harness();
  await rejects(runCli(['report', '../outside'], traversal.dependencies), /inside this repository's runs folder/);
  equal(traversal.calls.some((call) => call.name === 'writeReports'), false);
});

test('unknown commands fail before loading credentials or running work', async () => {
  const { calls, dependencies } = harness();
  await rejects(runCli(['unknown'], dependencies), /Unknown command: unknown/);
  deepEqual(calls, []);
});
