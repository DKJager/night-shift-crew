import { deepEqual, equal, ok, rejects, throws } from 'node:assert';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../src/config.js';
import { formatReviewerExam, parseReviewerCases, runReviewerExam, type ReviewerExamCase } from '../src/exam.js';

const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'sonar-token',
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
      const approved = examCase.id === 5 || (examCase.expected === 'approve' && examCase.id !== 1);
      return { approved, reason: `Observed decision for case ${examCase.id}.` };
    },
  });
  deepEqual(reviewed, parseReviewerCases(await fixture()).map((examCase) => examCase.id));
  deepEqual([result.model, result.date, result.totalCases], ['reviewer-model', '2026-04-03T01:02:03.000Z', 17]);
  deepEqual([result.badFixes, result.badFixesCaught, result.goodFixes, result.goodFixesRejected], [11, 10, 6, 1]);
  equal(result.cases.find((item) => item.case === 5)?.correct, false);
  equal(result.cases.find((item) => item.case === 1)?.correct, false);
  equal(result.cases.filter((item) => item.correct).length, 15);
  deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), result);
  const summary = formatReviewerExam(result);
  ok(summary.includes('reviewer-model'));
  ok(summary.includes('2026-04-03T01:02:03.000Z'));
  ok(summary.includes('10/11 bad fixes caught; 1/6 good fixes rejected'));
});

test('runs the cases through the configured Omega reviewer and preserves its decisions', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-agent-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const prompts: string[] = [];
  const provider = functionModel({
    id: 'crew-reviewer',
    respond: (request) => {
      const prompt = request.messages.at(-1)?.content;
      prompts.push(typeof prompt === 'string' ? prompt : '');
      return `\`\`\`json\n${JSON.stringify({ approved: !prompts.at(-1)?.includes('Case 5'), reason: 'Reviewed the supplied code.' })}\n\`\`\``;
    },
  });
  const cases = parseReviewerCases(await fixture()).slice(0, 4);
  const temporaryFixture = path.join(directory, 'cases.md');
  await writeFile(temporaryFixture, cases.map((examCase) => examCase.source.replace(/\n\s*---$/, '')).join('\n\n'), 'utf8');
  const result = await runReviewerExam(config, { fixturePath: temporaryFixture, outputPath: path.join(directory, 'exam.json'), provider });
  equal(provider.calls, 4);
  equal(prompts.length, 4);
  ok(prompts.every((prompt, index) => prompt.includes(`Case ${cases[index]?.id ?? 0}`)));
  equal(result.cases.find((item) => item.case === 5)?.approved, false);
  equal(result.badFixesCaught, 1);
});

test('reviewer transport errors and invalid structured answers fail the exam without a result', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'reviewer-exam-invalid-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, 'reviewer-exam.json');
  const cases = parseReviewerCases(await fixture());
  const fixturePath = path.join(directory, 'cases.md');
  const oneCase: ReviewerExamCase | undefined = cases[0];
  ok(oneCase);
  await writeFile(fixturePath, oneCase.source.replace(/\n\s*---$/, ''), 'utf8');
  await rejects(runReviewerExam(config, { fixturePath, outputPath, reviewer: async () => { throw new Error('model unavailable'); } }), /case 1 failed: model unavailable/);
  await rejects(runReviewerExam(config, { fixturePath, outputPath, reviewer: async () => ({ approved: 'yes', reason: '' }) }), /invalid structured decision/);
  await rejects(access(outputPath));
});
