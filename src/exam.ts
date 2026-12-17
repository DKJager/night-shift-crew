import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { chatCompletionsModel, runAgent, type ContentPart, type ModelProvider } from '@future-agi/omega-core';
import { createReviewerAgent } from './agents.js';
import { loadConfig, type ReviewerExamConfig } from './config.js';
import { writeJsonFile } from './store.js';
import { parseModelJson } from './model-json.js';

export interface ReviewerExamCase {
  id: number;
  issue: string;
  original: string;
  proposedFix: string;
  expected: 'approve' | 'reject';
  explanation: string;
}

export interface ReviewerExamCaseResult {
  case: number;
  expected: 'approve' | 'reject';
  approved: boolean | null;
  reason: string;
  unreadable: boolean;
  correct: boolean | null;
}

export interface ReviewerExamResult {
  version: 1;
  model: string;
  date: string;
  seed: number;
  totalCases: number;
  unreadable: number;
  badFixes: number;
  badFixesCaught: number;
  goodFixes: number;
  goodFixesRejected: number;
  cases: ReviewerExamCaseResult[];
}

export interface ReviewerExamOptions {
  fixturePath?: string;
  outputPath?: string;
  provider?: ModelProvider;
  reviewer?: (examCase: ReviewerExamCase) => Promise<unknown>;
  seed?: number;
  now?: () => Date;
}

/** Fixed LCG seed; the exam interleaves approvals and rejections without unseeded randomness. */
export const REVIEWER_EXAM_SEED = 20261217;

export function seededExamOrder<T>(items: readonly T[], seed = REVIEWER_EXAM_SEED): T[] {
  const shuffled = [...items];
  let state = seed >>> 0;
  for (let index = shuffled.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const other = Math.floor((state / 4294967296) * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other] as T, shuffled[index] as T];
  }
  return shuffled;
}

const caseHeading = /^\*\*Case (\d+)\*\*[ \t]*$/gm;
const caseBody = /^- \*\*Issue:\*\*[ \t]+([^\r\n]+)\r?\n- \*\*Original:\*\*[ \t]*\r?\n```[^\r\n]*\r?\n([\s\S]*?)```[ \t]*\r?\n- \*\*Proposed fix:\*\*[ \t]*\r?\n```[^\r\n]*\r?\n([\s\S]*?)```[ \t]*\r?\n- \*\*Verdict:\*\*[ \t]+(Approve|Reject)(?:[ \t]+—[ \t]+([^\r\n]+))?[ \t]*(?:\r?\n---[ \t]*)?$/;

function parseCase(id: number, body: string): ReviewerExamCase {
  const parsed = caseBody.exec(body);
  if (parsed === null || parsed[1]?.trim() === '' || parsed[2]?.trim() === '' || parsed[3]?.trim() === '') {
    throw new Error(`Reviewer exam case ${id} cannot be parsed.`);
  }
  return {
    id,
    issue: parsed[1].trim(),
    original: parsed[2],
    proposedFix: parsed[3],
    expected: parsed[4] === 'Approve' ? 'approve' : 'reject',
    explanation: parsed[5]?.trim() ?? '',
  };
}

function withoutPreamble(markdown: string, start: number): string {
  const preamble = markdown.slice(0, start).replace(/^\uFEFF/, '').trim();
  if (preamble !== '' && preamble !== '# Reviewer exam cases') throw new Error('Reviewer exam contains unexpected content before its cases.');
  return markdown;
}

export function parseReviewerCases(markdown: string): ReviewerExamCase[] {
  const headings = [...markdown.matchAll(caseHeading)];
  if (headings.length === 0) throw new Error('Reviewer exam contains no parseable cases.');
  withoutPreamble(markdown, headings[0]?.index ?? 0);
  const ids = new Set<number>();
  return headings.map((heading, index) => {
    const id = Number(heading[1]);
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) throw new Error(`Reviewer exam case ${heading[1]} has an invalid or duplicate id.`);
    ids.add(id);
    const start = (heading.index ?? 0) + heading[0].length;
    const end = headings[index + 1]?.index ?? markdown.length;
    const body = markdown.slice(start, end).trim().replace(/\r?\n\s*---[ \t]*$/, '');
    return parseCase(id, body);
  });
}

function responseText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content.map((part) => part.type === 'text' && typeof part.text === 'string' ? part.text : '').join('');
}

export function reviewerExamPrompt(examCase: ReviewerExamCase): string {
  return [
    'Review this proposed fix for correctness.',
    'Issue:',
    examCase.issue,
    'Original code:',
    examCase.original,
    'Proposed fix:',
    examCase.proposedFix,
  ].join('\n');
}

function configuredReviewer(config: ReviewerExamConfig, supplied?: ModelProvider): (examCase: ReviewerExamCase) => Promise<unknown> {
  const provider = supplied ?? chatCompletionsModel({
    id: 'crew-reviewer', model: config.reviewerModel, baseUrl: config.omegaModelEndpoint, apiKey: config.omegaApiKey,
  });
  const agent = createReviewerAgent(config, provider);
  return async (examCase) => {
    const result = await runAgent(agent, reviewerExamPrompt(examCase), { providers: [provider] });
    return responseText(result.content);
  };
}

function measuredDecision(value: unknown): { approved: boolean; reason: string } {
  const parsed = typeof value === 'string' ? parseModelJson(value) : value;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Reviewer returned an invalid structured decision.');
  const decision = parsed as Record<string, unknown>;
  if (typeof decision.approved !== 'boolean' || typeof decision.reason !== 'string' || decision.reason.trim() === '') {
    throw new Error('Reviewer returned an invalid structured decision.');
  }
  return { approved: decision.approved, reason: decision.reason };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatReviewerExam(result: ReviewerExamResult): string {
  return [
    `Reviewer exam: ${result.model} (${result.date})`,
    `${result.badFixesCaught}/${result.badFixes} bad fixes caught; ${result.goodFixesRejected}/${result.goodFixes} good fixes rejected.`,
    `${result.totalCases} cases measured with seed ${result.seed}; ${result.unreadable} answers unreadable.`,
  ].join('\n');
}

export async function runReviewerExam(config: ReviewerExamConfig, options: ReviewerExamOptions = {}): Promise<ReviewerExamResult> {
  const fixturePath = options.fixturePath ?? path.join(process.cwd(), 'test', 'fixtures', 'reviewer-cases.md');
  const outputPath = options.outputPath ?? path.join(process.cwd(), 'docs', 'reviewer-exam.json');
  const cases = parseReviewerCases(await readFile(fixturePath, 'utf8'));
  const seed = options.seed ?? REVIEWER_EXAM_SEED;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Reviewer exam seed must be a uint32.');
  const review = options.reviewer ?? configuredReviewer(config, options.provider);
  const measured: ReviewerExamCaseResult[] = [];
  for (const examCase of seededExamOrder(cases, seed)) {
    let answer: unknown;
    try { answer = await review(examCase); }
    catch (error) { throw new Error(`Reviewer exam case ${examCase.id} failed: ${errorText(error)}`); }
    try {
      const decision = measuredDecision(answer);
      measured.push({
        case: examCase.id, expected: examCase.expected, approved: decision.approved, reason: decision.reason,
        unreadable: false, correct: decision.approved === (examCase.expected === 'approve'),
      });
    } catch (error) {
      measured.push({
        case: examCase.id, expected: examCase.expected, approved: null, reason: errorText(error),
        unreadable: true, correct: null,
      });
    }
  }
  const bad = measured.filter((item) => item.expected === 'reject');
  const good = measured.filter((item) => item.expected === 'approve');
  const result: ReviewerExamResult = {
    version: 1, model: config.reviewerModel, date: (options.now?.() ?? new Date()).toISOString(), seed,
    totalCases: measured.length, unreadable: measured.filter((item) => item.unreadable).length,
    badFixes: bad.length, badFixesCaught: bad.filter((item) => item.approved === false).length,
    goodFixes: good.length, goodFixesRejected: good.filter((item) => item.approved === false).length,
    cases: measured,
  };
  await writeJsonFile(outputPath, result);
  return result;
}

async function main(): Promise<void> {
  try {
    const result = await runReviewerExam(loadConfig('reviewer-exam'));
    console.log(formatReviewerExam(result));
    console.log(`Result written to ${path.join(process.cwd(), 'docs', 'reviewer-exam.json')}`);
  } catch (error) {
    console.error('Error:', errorText(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
