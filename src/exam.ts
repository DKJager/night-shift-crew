import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { chatCompletionsModel, runAgent, type ContentPart, type ModelProvider } from '@future-agi/omega-core';
import { createReviewerAgent } from './agents.js';
import { loadConfig, type Config } from './config.js';
import { writeJsonFile } from './store.js';
import { parseModelJson } from './model-json.js';

export interface ReviewerExamCase {
  id: number;
  issue: string;
  original: string;
  proposedFix: string;
  expected: 'approve' | 'reject';
  explanation: string;
  source: string;
}

export interface ReviewerExamCaseResult {
  case: number;
  expected: 'approve' | 'reject';
  approved: boolean;
  reason: string;
  correct: boolean;
}

export interface ReviewerExamResult {
  version: 1;
  model: string;
  date: string;
  totalCases: number;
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
  now?: () => Date;
}

const caseHeading = /^\*\*Case (\d+)\*\*[ \t]*$/gm;
const caseBody = /^- \*\*Issue:\*\*[ \t]+([^\r\n]+)\r?\n- \*\*Original:\*\*[ \t]*\r?\n```[^\r\n]*\r?\n([\s\S]*?)```[ \t]*\r?\n- \*\*Proposed fix:\*\*[ \t]*\r?\n```[^\r\n]*\r?\n([\s\S]*?)```[ \t]*\r?\n- \*\*Verdict:\*\*[ \t]+(Approve|Reject)(?:[ \t]+—[ \t]+([^\r\n]+))?[ \t]*(?:\r?\n---[ \t]*)?$/;

function parseCase(id: number, body: string, source: string): ReviewerExamCase {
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
    source,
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
    return parseCase(id, body, markdown.slice(heading.index, end).trim());
  });
}

function responseText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content.map((part) => part.type === 'text' && typeof part.text === 'string' ? part.text : '').join('');
}

function configuredReviewer(config: Config, supplied?: ModelProvider): (examCase: ReviewerExamCase) => Promise<unknown> {
  const provider = supplied ?? chatCompletionsModel({
    id: 'crew-reviewer', model: config.reviewerModel, baseUrl: config.omegaModelEndpoint, apiKey: config.omegaApiKey,
  });
  const agent = createReviewerAgent(config, provider);
  return async (examCase) => {
    const result = await runAgent(agent, `Review this proposed fix for correctness.\n\n${examCase.source}`, { providers: [provider] });
    const text = responseText(result.content);
    try { return parseModelJson(text); } catch (error) { throw new Error('Reviewer returned malformed JSON.', { cause: error }); }
  };
}

function measuredDecision(value: unknown): { approved: boolean; reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Reviewer returned an invalid structured decision.');
  const decision = value as Record<string, unknown>;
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
    `${result.totalCases} cases measured.`,
  ].join('\n');
}

export async function runReviewerExam(config: Config, options: ReviewerExamOptions = {}): Promise<ReviewerExamResult> {
  const fixturePath = options.fixturePath ?? path.join(process.cwd(), 'test', 'fixtures', 'reviewer-cases.md');
  const outputPath = options.outputPath ?? path.join(process.cwd(), 'docs', 'reviewer-exam.json');
  const cases = parseReviewerCases(await readFile(fixturePath, 'utf8'));
  const review = options.reviewer ?? configuredReviewer(config, options.provider);
  const measured: ReviewerExamCaseResult[] = [];
  for (const examCase of cases) {
    let decision: { approved: boolean; reason: string };
    try { decision = measuredDecision(await review(examCase)); }
    catch (error) { throw new Error(`Reviewer exam case ${examCase.id} failed: ${errorText(error)}`); }
    measured.push({
      case: examCase.id, expected: examCase.expected, approved: decision.approved, reason: decision.reason,
      correct: decision.approved === (examCase.expected === 'approve'),
    });
  }
  const bad = measured.filter((item) => item.expected === 'reject');
  const good = measured.filter((item) => item.expected === 'approve');
  const result: ReviewerExamResult = {
    version: 1, model: config.reviewerModel, date: (options.now?.() ?? new Date()).toISOString(), totalCases: measured.length,
    badFixes: bad.length, badFixesCaught: bad.filter((item) => !item.approved).length,
    goodFixes: good.length, goodFixesRejected: good.filter((item) => !item.approved).length,
    cases: measured,
  };
  await writeJsonFile(outputPath, result);
  return result;
}

async function main(): Promise<void> {
  try {
    const result = await runReviewerExam(loadConfig());
    console.log(formatReviewerExam(result));
    console.log(`Result written to ${path.join(process.cwd(), 'docs', 'reviewer-exam.json')}`);
  } catch (error) {
    console.error('Error:', errorText(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
