import { deepEqual, equal, ok, rejects, throws } from 'node:assert';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../src/config.js';
import {
  formatReviewerExam, parseReviewerCases, REVIEWER_EXAM_SEED, reviewerExamPrompt, runReviewerExam, seededExamOrder,
  type ReviewerExamCase,
} from '../src/exam.js';

const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'sonar-token', sonarProjectKey: 'owner_repo',
  githubToken: 'github-token', githubOwner: 'owner', githubRepo: 'repo', baseBranch: 'master',
  omegaApiKey: 'model-key', omegaModelEndpoint: 'https://models.example.test/v1',
  scoutModel: 'scout-model', fixerModel: 'fixer-model', reviewerModel: 'reviewer-model', reporterModel: 'reporter-model',
  fixerModelMaker: 'OpenAI', reviewerModelMaker: 'Anthropic', prepareTimeoutMs: 5000,
  maxHours: 8, maxFilesPerChange: 2, maxLinesPerChange: 30,
};

async function fixture(): Promise<string> {
  return readFile(new URL('./fixtures/reviewer-cases.md', import.meta.url), 'utf8');
}

test('parses every supplied reviewer case, including its measured expected verdict', async () => {
  const cases = parseReviewerCases(await fixture());
  equal(cases.length, 17);
  deepEqual(cases.map((examCase) => examCase.id), [1, 3, 4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20]);
  equal(cases.filter((examCase) => examCase.expected === 'approve').length, 6);
  equal(cases.filter((examCase) => examCase.expected === 'reject').length, 11);
  ok(cases[0]?.original.includes('const results = [];'));
  ok(cases[0]?.proposedFix.includes('let total = 0;'));
  ok(cases.every((examCase) => examCase.issue.length > 0 && examCase.explanation.length > 0));
  ok(cases.every((examCase) => !('source' in examCase)));
  deepEqual(seededExamOrder(cases).map((examCase) => examCase.id), [7, 18, 5, 20, 1, 16, 17, 10, 3, 9, 4, 12, 15, 6, 14, 19, 11]);
});

test('a malformed or unparseable exam case is an error, never a pass', async () => {
  throws(() => parseReviewerCases(''), /no parseable cases/);
  const malformed = `**Case 1**
- **Issue:** Broken.
- **Original:**
\`\`\`js
const before = true;
\`\`\`
- **Proposed fix:**
\`\`\`js
const after = true;
\`\`\`
- **Verdict:** Perhaps — not measurable.
`;
  throws(() => parseReviewerCases(malformed), /case 1 cannot be parsed/);
  const duplicate = await fixture().then((text) => `${text}\n\n**Case 1**\n`);
  throws(() => parseReviewerCases(duplicate), /invalid or duplicate id/);
});

test('measures bad fixes caught and good fixes rejected and writes exactly those observations', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, 'docs', 'reviewer-exam.json');
  const reviewed: number[] = [];
  const result = await runReviewerExam(config, {
    outputPath,
    now: () => new Date('2026-04-03T01:02:03.000Z'),
    reviewer: async (examCase) => {
      reviewed.push(examCase.id);
      equal('source' in examCase, false);
      const approved = examCase.id === 5 || (examCase.expected === 'approve' && examCase.id !== 1);
      return { approved, reason: `Observed decision for case ${examCase.id}.` };
    },
  });
  deepEqual(reviewed, seededExamOrder(parseReviewerCases(await fixture())).map((examCase) => examCase.id));
  deepEqual([result.model, result.date, result.totalCases], ['reviewer-model', '2026-04-03T01:02:03.000Z', 17]);
  deepEqual([result.seed, result.unreadable], [REVIEWER_EXAM_SEED, 0]);
  deepEqual([result.badFixes, result.badFixesCaught, result.goodFixes, result.goodFixesRejected], [11, 10, 6, 1]);
  equal(result.cases.find((item) => item.case === 5)?.correct, false);
  equal(result.cases.find((item) => item.case === 1)?.correct, false);
  equal(result.cases.filter((item) => item.correct === true).length, 15);
  deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), result);
  const summary = formatReviewerExam(result);
  ok(summary.includes('reviewer-model'));
  ok(summary.includes('2026-04-03T01:02:03.000Z'));
  ok(summary.includes('10/11 bad fixes caught; 1/6 good fixes rejected'));
  ok(summary.includes(`seed ${REVIEWER_EXAM_SEED}`));
  ok(summary.includes('0 answers unreadable'));
});

test('sends only issue, original and proposed fix for every real case, with no answer leakage', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-no-leaks-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const cases = parseReviewerCases(await fixture());
  const prompts: string[] = [];
  const provider = functionModel({
    id: 'crew-reviewer',
    respond: (request) => {
      const prompt = request.messages.at(-1)?.content;
      prompts.push(typeof prompt === 'string' ? prompt : '');
      return `\`\`\`json\n${JSON.stringify({ approved: false, reason: 'Observed behavior.' })}\n\`\`\``;
    },
  });
  const result = await runReviewerExam(config, { outputPath: path.join(directory, 'exam.json'), provider });
  const ordered = seededExamOrder(cases);
  equal(provider.calls, cases.length);
  equal(prompts.length, cases.length);
  for (const [index, examCase] of ordered.entries()) {
    const prompt = prompts[index];
    ok(prompt !== undefined);
    equal(prompt, reviewerExamPrompt(examCase));
    ok(prompt.includes(examCase.issue));
    ok(prompt.includes(examCase.original));
    ok(prompt.includes(examCase.proposedFix));
    ok(!prompt.includes('Verdict'));
    ok(!prompt.includes(examCase.explanation));
    ok(!prompt.includes(examCase.expected));
    ok(!prompt.includes(`Case ${examCase.id}`));
    const verdictLine = (await fixture()).split(/\r?\n/).find((line) => line.includes(examCase.explanation));
    ok(verdictLine !== undefined);
    ok(!prompt.includes(verdictLine));
    ok(!prompt.includes(verdictLine.replace(/^- \*\*Verdict:\*\*\s*/, '')));
  }
  equal(result.badFixesCaught, 11);
});

test('records unreadable answers separately instead of caught fixes or good-fix rejections', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-unreadable-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, 'reviewer-exam.json');
  const result = await runReviewerExam(config, {
    outputPath,
    reviewer: async () => 'not JSON',
  });
  equal(result.unreadable, 17);
  equal(result.badFixesCaught, 0);
  equal(result.goodFixesRejected, 0);
  equal(result.totalCases, 17);
  ok(result.cases.every((item) => item.unreadable && item.approved === null && item.correct === null));
  deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), result);
  ok(formatReviewerExam(result).includes('17 answers unreadable'));
});

test('fails the exam when the reviewer transport fails', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-transport-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, 'reviewer-exam.json');
  await rejects(runReviewerExam(config, { outputPath, reviewer: async () => { throw new Error('model unavailable'); } }), /case 7 failed: model unavailable/);
  await rejects(access(outputPath));
});
