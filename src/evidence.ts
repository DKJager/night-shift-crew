import path from 'node:path';
import { readJsonFile, writeJsonFile } from './store.js';
import type { QualityGateStatus } from './sonar.js';
import type { ReviewDecision } from './agents.js';

export interface DiffEvidence {
  files: number;
  changedLines: number;
}

export interface TestEvidence {
  command: string;
  prepareCommand: string | null;
  passed: boolean;
  detail: string;
}

export interface PullRequestEvidence {
  number: number | null;
  url: string | null;
  head: string;
  base: string;
}

export interface EvidenceBundle {
  version: 1;
  issue: {
    key: string;
    rule: string | null;
    message: string | null;
  };
  tirion: {
    sessionId: string | null;
    summary: string | null;
  };
  commitSha: string | null;
  diff: DiffEvidence | null;
  changedFiles: string[] | null;
  tests: TestEvidence;
  pullRequest: PullRequestEvidence;
  qualityGate: {
    status: QualityGateStatus | null;
    readAt: string | null;
  };
  reviewer: {
    model: string;
    maker: string;
    decision: 'approved' | 'rejected' | null;
    reason: string | null;
  };
  checkpoints: Record<string, string>;
  outcome: 'merged' | 'left_open' | 'dropped' | null;
  reason: string | null;
}

export function evidencePath(runDirectory: string, issueKey: string): string {
  return path.join(runDirectory, 'evidence', `${issueKey}.json`);
}

export function initialEvidence(input: { issueKey: string; rule?: string; message?: string }, baseBranch: string, reviewerModel: string, reviewerMaker: string): EvidenceBundle {
  return {
    version: 1,
    issue: { key: input.issueKey, rule: input.rule ?? null, message: input.message ?? null },
    tirion: { sessionId: null, summary: null },
    commitSha: null,
    diff: null,
    changedFiles: null,
    tests: { command: 'npm test', prepareCommand: null, passed: false, detail: 'Not run.' },
    pullRequest: { number: null, url: null, head: `crew/${input.issueKey}`, base: baseBranch },
    qualityGate: { status: null, readAt: null },
    reviewer: { model: reviewerModel, maker: reviewerMaker, decision: null, reason: null },
    checkpoints: {},
    outcome: null,
    reason: null,
  };
}

export async function saveEvidence(runDirectory: string, bundle: EvidenceBundle): Promise<void> {
  await writeJsonFile(evidencePath(runDirectory, bundle.issue.key), bundle);
}

export async function readEvidence(runDirectory: string, input: { issueKey: string; rule?: string; message?: string }, baseBranch: string, reviewerModel: string, reviewerMaker: string): Promise<EvidenceBundle> {
  try { return await readJsonFile<EvidenceBundle>(evidencePath(runDirectory, input.issueKey)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot resume evidence bundle; existing evidence must not be replaced with defaults.');
    return initialEvidence(input, baseBranch, reviewerModel, reviewerMaker);
  }
}

export function reviewEvidence(review: ReviewDecision, valid: boolean): Pick<EvidenceBundle['reviewer'], 'decision' | 'reason'> {
  return { decision: valid ? review.approved ? 'approved' : 'rejected' : null, reason: valid ? review.reason : 'Reviewer returned an invalid structured decision.' };
}

export function evidenceSummary(bundle: EvidenceBundle): string {
  const value = (input: string | number | null): string => input === null ? 'Not available' : String(input);
  const changedFilesInfo = bundle.changedFiles?.length ? `Files: ${bundle.changedFiles.join(', ')}` : 'No files recorded';
  return [
    '## Night Shift Crew evidence',
    `- Issue: ${bundle.issue.key} — ${value(bundle.issue.rule)} — ${value(bundle.issue.message)}`,
    `- Tirion session: ${value(bundle.tirion.sessionId)}`,
    `- Commit: ${value(bundle.commitSha)}`,
    `- Diff: ${value(bundle.diff?.files ?? null)} files, ${value(bundle.diff?.changedLines ?? null)} changed lines`,
    `- Changed files: ${changedFilesInfo}`,
    `- Tests: ${bundle.tests.command}; passed: ${bundle.tests.passed}; ${bundle.tests.detail}`,
    `- Pull request: ${value(bundle.pullRequest.number)} ${value(bundle.pullRequest.url)}`,
    `- SonarQube gate: ${value(bundle.qualityGate.status)}; read at ${value(bundle.qualityGate.readAt)}`,
    `- Reviewer: ${bundle.reviewer.model} (${bundle.reviewer.maker}); ${value(bundle.reviewer.decision)}; ${value(bundle.reviewer.reason)}`,
    `- Checkpoints: ${Object.entries(bundle.checkpoints).map(([step, time]) => `${step} ${time}`).join(', ') || 'None recorded'}`,
    'A person must sign off the nightly pull request before it reaches the configured base branch.',
  ].join('\n');
}
