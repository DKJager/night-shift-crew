import { deepEqual, equal, ok, rejects } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateHtmlReport, generateMarkdownReport, ledgerReport, parseLedgerEntry, writeMorningReports, type LedgerEntry } from '../src/report.js';

function entry(kind: LedgerEntry['kind'], outcome: string, timestamp: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return { kind, outcome, timestamp, ...extra };
}

const ledger: LedgerEntry[] = [
  entry('shift', 'started', '2026-04-01T22:00:00.000Z'),
  entry('job', 'tried', '2026-04-01T22:01:00.000Z', { issueKey: 'S1' }),
  entry('job', 'left_open', '2026-04-01T22:30:00.000Z', { issueKey: 'S1', reason: 'Reviewer rejected: incorrect null handling.' }),
  entry('gate', 'not OK', '2026-04-01T22:31:00.000Z', { issueKey: 'S1' }),
  entry('review', 'rejected', '2026-04-01T22:30:00.000Z', { issueKey: 'S1', fixer: 'OpenAI', reviewer: 'Incorrect null handling.' }),
  entry('tokens', 'reported', '2026-04-01T22:30:00.000Z', { issueKey: 'S1', tokens: { inputTokens: 20, outputTokens: 5 } }),
  entry('crash', 'failed', '2026-04-01T22:40:00.000Z', { location: 'S1: review', reason: 'Model unavailable.' }),
  entry('resume', 'finished', '2026-04-01T22:45:00.000Z', { issueKey: 'S1', location: 'S1: review' }),
  entry('job', 'tried', '2026-04-01T22:50:00.000Z', { issueKey: 'S2' }),
  entry('job', 'merged', '2026-04-01T23:00:00.000Z', { issueKey: 'S2', reason: 'All four merge conditions passed.' }),
  entry('gate', 'OK', '2026-04-01T23:00:00.000Z', { issueKey: 'S2' }),
  entry('shift', 'finished', '2026-04-02T00:00:00.000Z'),
];

test('the morning report derives every number from the ledger and puts Needs you first', async () => {
  const markdown = await generateMarkdownReport(ledger);
  ok(markdown.indexOf('## Needs you') < markdown.indexOf('## Shift'));
  ok(markdown.includes('Hours worked: 2h 0m'));
  ok(markdown.includes('- Tried: 2\n- Merged: 1\n- Left open: 1\n- Dropped: 0\n- Issues closed: 1'));
  ok(markdown.includes('Model tokens: 25'));
  ok(markdown.includes('**S1**: Reviewer rejected: incorrect null handling.'));
  ok(markdown.includes('**S1** left_open: Reviewer rejected: incorrect null handling.'));
  ok(markdown.includes('**S2** merged: All four merge conditions passed.'));
  ok(markdown.includes('resumed at S1: review'));
  ok(markdown.includes('Latest: S2 — OK'));
  const html = await generateHtmlReport(ledger);
  ok(html.startsWith('<!doctype html>'));
  ok(!html.includes('<script'));
  ok(html.includes('Hours worked: 2h 0m'));
});

test('nightly human sign-off is the first need and quality-budget stop is visible in both reports', async () => {
  const amended = [
    ...ledger,
    entry('quality_budget', 'stopped', '2026-04-02T00:00:00.000Z', { reason: 'new_coverage=ERROR. No new jobs will start.' }),
    entry('nightly', 'published', '2026-04-02T00:00:00.000Z', { branch: 'night/2026-04-01', prNumber: '44', prUrl: 'https://example.test/pull/44', reason: 'Human sign-off required.' }),
  ];
  const data = ledgerReport(amended);
  ok(data.needsYou[0]?.issue.includes('Nightly PR #44'));
  ok(data.needsYou[0]?.reason.includes('new_coverage=ERROR'));
  equal(data.nightlyPullRequest?.branch, 'night/2026-04-01');
  const markdown = await generateMarkdownReport(amended);
  ok(markdown.indexOf('Nightly PR #44') < markdown.indexOf('**S1**: Reviewer rejected'));
  ok(markdown.includes('Human sign-off: required before merge to the configured base branch'));
  ok(markdown.includes('new_coverage=ERROR. No new jobs will start.'));
  const html = await generateHtmlReport(amended);
  ok(html.includes('Nightly PR #44'));
  ok(html.includes('new_coverage=ERROR'));
});

test('only an observed base-branch move produces a movement warning in both reports', async () => {
  const nightly = entry('nightly', 'published', '2026-04-02T00:00:00.000Z', { branch: 'night/2026-04-01', prNumber: '44', prUrl: 'https://example.test/pull/44' });
  const baseline = entry('base_branch', 'baseline', '2026-04-01T22:00:00.000Z', { branch: 'master', reason: 'master started at abc.' });
  const unchanged = entry('base_branch', 'unchanged', '2026-04-02T00:00:00.000Z', { branch: 'master', reason: 'master remained at abc; it did not move during the shift.' });
  const stable = ledgerReport([...ledger, nightly, baseline, unchanged]);
  equal(stable.baseBranchStatus, unchanged.reason);
  ok(!stable.needsYou[0]?.reason.includes('moved during the shift'));
  ok(!(await generateHtmlReport([...ledger, nightly, baseline, unchanged])).includes('MOVED:'));
  const moved = entry('base_branch', 'moved', '2026-04-02T00:00:00.000Z', { branch: 'master', reason: 'Base branch master moved during the shift: abc to def. No rebase or force-push was performed.' });
  const data = ledgerReport([...ledger, nightly, baseline, moved]);
  equal(data.baseBranchStatus, `MOVED: ${moved.reason}`);
  ok(data.needsYou[0]?.reason.includes(moved.reason ?? ''));
  ok((await generateMarkdownReport([...ledger, nightly, baseline, moved])).includes(moved.reason ?? ''));
  const stableAfterMoving = ledgerReport([...ledger, nightly, baseline, moved, { ...unchanged, timestamp: '2026-04-02T00:01:00.000Z' }]);
  equal(stableAfterMoving.baseBranchStatus, `MOVED: ${moved.reason}`);
  ok(stableAfterMoving.needsYou[0]?.reason.includes(moved.reason ?? ''));
});

test('report generation rejects a number that is not in the ledger', async () => {
  const forged = [...ledger, { ...ledger[0], merged: 999 } as unknown as LedgerEntry];
  await rejects(generateMarkdownReport(forged), /unverified field: merged/);
  const forgedTokens = [...ledger, entry('tokens', 'reported', '2026-04-01T23:00:00.000Z', { tokens: { totalTokens: 900 } }), entry('tokens', 'reported', '2026-04-01T23:01:00.000Z', { tokens: { invented: 1 } as never })];
  await rejects(generateHtmlReport(forgedTokens), /unsupported numeric field/);
  await rejects(generateMarkdownReport([...ledger, entry('job', '999', '2026-04-01T23:00:00.000Z', { issueKey: 'S999' })]), /unknown job outcome/);
});

test('malformed and unverifiable ledger records fail closed', () => {
  for (const bad of [null, [], {}, { ...ledger[0], timestamp: 'tomorrow' }, { ...ledger[0], kind: '__proto__' }, { ...ledger[0], outcome: 7 }]) {
    let error: unknown;
    try { parseLedgerEntry(bad); } catch (caught) { error = caught; }
    ok(error instanceof Error);
  }
  equal(parseLedgerEntry(ledger[5]).tokens?.totalTokens, undefined);
  const missingStart = ledger.filter((item) => item !== ledger[0]);
  let error: unknown;
  try { ledgerReport(missingStart); } catch (caught) { error = caught; }
  ok(error instanceof Error && error.message.includes('start time'));
});

test('report files contain the same validated ledger projection', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'report-output-'));
  try {
    const runDirectory = path.join(directory, 'runs', 'run-1');
    await mkdir(runDirectory, { recursive: true });
    await writeFile(path.join(runDirectory, 'ledger.jsonl'), `${JSON.stringify(ledger[0])}\n`, 'utf8');
    const written = await writeMorningReports('run-1', new Date('2026-04-01T23:00:00.000Z'), runDirectory);
    equal(written.markdownPath, path.join(runDirectory, 'morning-report.md'));
    equal(written.htmlPath, path.join(runDirectory, 'morning-report.html'));
    const now = new Date('2026-04-01T23:00:00.000Z');
    equal(await readFile(written.markdownPath, 'utf8'), await generateMarkdownReport([ledger[0]!], now));
    equal(await readFile(written.htmlPath, 'utf8'), await generateHtmlReport([ledger[0]!], now));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a kill followed by a finished resume is reported in Markdown and HTML', async () => {
  const stopped = [
    entry('shift', 'started', '2026-12-21T22:00:00.000Z'),
    entry('job', 'tried', '2026-12-21T22:10:00.000Z', { issueKey: 'S1' }),
    entry('resume', 'started', '2026-12-21T22:20:00.000Z', { issueKey: 'S1', location: 'S1: publish' }),
    entry('job', 'merged', '2026-12-21T22:25:00.000Z', { issueKey: 'S1', reason: 'All four merge conditions passed.' }),
    entry('resume', 'finished', '2026-12-21T22:26:00.000Z', { issueKey: 'S1', location: 'S1: publish' }),
    entry('shift', 'finished', '2026-12-21T22:30:00.000Z'),
  ];
  const data = ledgerReport(stopped);
  equal(data.crashes.length, 1);
  equal(data.crashes[0]?.time, '2026-12-21T22:10:00.000Z');
  equal(data.crashes[0]?.location, 'stopped abruptly (no crash entry was written); resumed at S1: publish; resume finished');
  const markdown = await generateMarkdownReport(stopped);
  ok(markdown.includes('2026-12-21T22:10:00.000Z: stopped abruptly (no crash entry was written); resumed at S1: publish; resume finished'));
  ok((await generateHtmlReport(stopped)).includes('2026-12-21T22:10:00.000Z: stopped abruptly (no crash entry was written); resumed at S1: publish; resume finished'));
});

test('one resume of two jobs is one abrupt stop in both reports', async () => {
  const stopped = [
    entry('shift', 'started', '2026-12-21T22:00:00.000Z'),
    entry('job', 'tried', '2026-12-21T22:01:00.000Z', { issueKey: 'S1' }),
    entry('resume', 'started', '2026-12-21T22:02:00.000Z', { issueKey: 'S1', location: 'S1: publish' }),
    entry('resume', 'finished', '2026-12-21T22:03:00.000Z', { issueKey: 'S1', location: 'S1: publish' }),
    entry('job', 'tried', '2026-12-21T22:04:00.000Z', { issueKey: 'S2' }),
    entry('resume', 'started', '2026-12-21T22:05:00.000Z', { issueKey: 'S2', location: 'S2: gate' }),
    entry('resume', 'finished', '2026-12-21T22:06:00.000Z', { issueKey: 'S2', location: 'S2: gate' }),
    entry('shift', 'finished', '2026-12-21T22:07:00.000Z'),
  ];
  const data = ledgerReport(stopped);
  equal(data.crashes.length, 1);
  equal(data.crashes[0]?.time, '2026-12-21T22:01:00.000Z');
  ok(data.crashes[0]?.location.includes('resumed at S1: publish and S2: gate'));
  ok(data.crashes[0]?.location.includes('resumes finished'));
  const markdown = await generateMarkdownReport(stopped);
  const html = await generateHtmlReport(stopped);
  equal(markdown.split('stopped abruptly (no crash entry was written)').length - 1, 1);
  equal(html.split('stopped abruptly (no crash entry was written)').length - 1, 1);
  for (const text of ['S1: publish', 'S2: gate', 'resumes finished']) {
    ok(markdown.includes(text));
    ok(html.includes(text));
  }
});

test('a recorded crash and its resume are shown once', () => {
  const data = ledgerReport(ledger);
  equal(data.crashes.length, 1);
  equal(data.crashes[0]?.time, '2026-04-01T22:40:00.000Z');
  equal(data.crashes[0]?.location, 'S1: review; resumed at S1: review');
});

test('a clean shift still records no crashes or resumes', async () => {
  const clean = [
    entry('shift', 'started', '2026-12-21T22:00:00.000Z'),
    entry('shift', 'finished', '2026-12-21T22:30:00.000Z'),
  ];
  deepEqual(ledgerReport(clean).crashes, []);
  ok((await generateMarkdownReport(clean)).includes('## Crashes and resumption\n\n- None recorded.'));
  ok((await generateHtmlReport(clean)).includes('<h2>Crashes and resumption</h2><ul><li>None recorded.</li></ul>'));
});

test('zero and missing measurements are distinguished and HTML is escaped', async () => {
  const simple = [entry('shift', 'started', '2026-01-01T00:00:00.000Z'), entry('tokens', 'reported', '2026-01-01T00:01:00.000Z', { tokens: { totalTokens: 0 } })];
  const data = ledgerReport(simple, new Date('2026-01-01T00:00:30.000Z'));
  equal(data.tokensUsed, '0');
  deepEqual(data.jobs, { tried: 0, merged: 0, open: 0, dropped: 0 });
  const failed = [...simple, entry('job', 'tried', '2026-01-01T00:01:00.000Z', { issueKey: 'S1' }), entry('job', 'failed', '2026-01-01T00:02:00.000Z', { issueKey: 'S1', reason: 'Model unavailable.' })];
  equal(ledgerReport(failed, new Date('2026-01-01T00:03:00.000Z')).jobs.tried, 1);
  const html = await generateHtmlReport([...simple, entry('job', 'failed', '2026-01-01T00:01:00.000Z', { issueKey: '<script>alert(1)</script>', reason: '<unsafe>' })], new Date('2026-01-01T00:02:00.000Z'));
  ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  ok(!html.includes('<script>alert(1)</script>'));
  equal(ledgerReport(simple.slice(0, 1), new Date('2026-01-01T00:01:00.000Z')).tokensUsed, 'Not reported by providers.');
});
