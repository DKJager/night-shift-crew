import path from 'node:path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'node:crypto';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  workflowEdge,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
} from '@future-agi/omega-core';
import type { Config } from './config.js';
import { appendJsonlLine, getRunDir, readJsonFile, readJsonlFile, writeJsonFile } from './store.js';
import { logEvent } from './nightlog.js';
import { createCrewAgents, type NightJob, type ReviewDecision } from './agents.js';
import { runTirion, type TirionResult } from './tirion.js';
import { checkChangedFiles, checkDiffLimits, prepareWorktree as runPrepareCommand, runTests } from './checks.js';
import { addWorktree, branchExistsOnOrigin, commit, createWorktree, fetchNightlyBranch, getCommitSha, getDiff, getDiffStats, pruneWorktrees, push, removeWorktree, worktreeExists, type DiffStats } from './git.js';
import { findPullRequest, githubConfigFrom, isNothingToPublish, mergePullRequest, NOTHING_TO_PUBLISH, openPullRequest, updatePullRequest, type PullRequest, type PullRequestState } from './github.js';
import { getQualityGateDetails, NOT_READY_GATE_TIMEOUT_MS, type QualityGateStatus } from './sonar.js';
import { evidenceSummary, initialEvidence, readEvidence, reviewEvidence, saveEvidence, type EvidenceBundle } from './evidence.js';
import { parseModelJson } from './model-json.js';

function defaultNightlyBranch(): string {
  return `night/${new Date().toISOString().slice(0, 10)}`;
}

export type JobInput = NightJob & { runId: string };
export type JobStatus = 'merged' | 'left_open' | 'dropped';

const execFileAsync = promisify(execFile);
let execFileImpl = execFileAsync;

export function setExecFileImplementation(impl: typeof execFileAsync): void {
  execFileImpl = impl;
}
export type JobResult = {
  status: JobStatus;
  issueKey: string;
  branch: string;
  reason: string;
  prNumber?: string;
};
export type CheckResult = {
  passed: boolean;
  testsPassed: boolean;
  files: number;
  lines: number;
  reason: string;
  diff: string;
  extraFiles?: string[];
};
export type PublishResult = {
  branch: string;
  prNumber: string;
  createdPullRequest: boolean;
  prState: PullRequestState;
  prUrl: string | null;
  prUpdatedAt: string | null;
  nothingToPublish?: boolean;
};
export type JobCheckpoint = {
  version: 1;
  jobId: string;
  input: JobInput;
  workflowRunId?: string;
  checkpoint: AgentWorkflowCheckpoint;
  timestamp: string;
  result?: JobResult;
};
export type JobExecution = {
  result: JobResult;
  resumed: boolean;
  run?: AgentWorkflowRunOutput;
};

export interface JobDependencies {
  readonly repositoryDir: string;
  readonly worktreeDir: string;
  readonly projectKey: string;
  readonly repositoryUrl: string;
  readonly baseBranch: string;
  readonly runTirion: (promptFile: string, timeoutMs: number, cwd: string) => Promise<TirionResult>;
  readonly runPrepareCommand: (command: string, timeoutMs: number, cwd: string) => Promise<boolean>;
  readonly runTests: (timeoutMs: number, cwd: string) => Promise<boolean>;
  readonly checkDiffLimits: (maxFiles: number, maxLines: number, timeoutMs: number, cwd: string) => Promise<DiffStats & { withinLimits: boolean }>;
  readonly checkChangedFiles: (timeoutMs: number, cwd: string) => Promise<boolean>;
  readonly addWorktree: (branch: string, cwd: string, timeoutMs: number, repositoryDir: string) => Promise<void>;
  readonly createWorktree: (branch: string, cwd: string, baseBranch: string, timeoutMs: number, repositoryDir: string) => Promise<void>;
  readonly fetchNightlyBranch: (branch: string, timeoutMs: number, repositoryDir: string) => Promise<void>;
  readonly worktreeExists: (cwd: string, timeoutMs: number, repositoryDir: string) => Promise<boolean>;
  readonly removeWorktree: (cwd: string, timeoutMs: number, repositoryDir: string) => Promise<void>;
  readonly pruneWorktrees: (timeoutMs: number, repositoryDir: string) => Promise<void>;
  readonly getDiffStats: (timeoutMs: number, cwd: string) => Promise<DiffStats>;
  readonly getDiff: (timeoutMs: number, cwd: string) => Promise<string>;
  readonly branchExistsOnOrigin: (branch: string, timeoutMs: number, repositoryDir: string) => Promise<boolean>;
  readonly getCommitSha?: (timeoutMs: number, cwd: string) => Promise<string>;
  readonly updatePullRequest?: (prNumber: string, title: string, body: string, timeoutMs: number) => Promise<void>;
  readonly commit: (message: string, timeoutMs: number, cwd: string) => Promise<void>;
  readonly push: (branch: string, timeoutMs: number, cwd: string) => Promise<void>;
  readonly findPullRequest: (branch: string, timeoutMs: number) => Promise<PullRequest | string | null>;
  readonly openPullRequest: (branch: string, title: string, body: string, timeoutMs: number, baseBranch: string) => Promise<string>;
  readonly mergePullRequest: (prNumber: string, timeoutMs: number) => Promise<void>;
  readonly getQualityGateStatus: (projectKey: string, prNumber: string, timeoutMs: number) => Promise<import('./sonar.js').QualityGateDetails | QualityGateStatus | boolean>;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly gatePolls: number;
  readonly gateIntervalMs: number;
  readonly gateNotReadyTimeoutMs?: number;
  readonly now?: () => Date;
  readonly timeoutMs: number;
  readonly prepareTimeoutMs: number;
}

export type JobOptions = {
  repositoryDir?: string;
  worktreeDir?: string;
  projectKey?: string;
  checkpointDir?: string;
  effectsPath?: string;
  baseBranch?: string;
  providers?: readonly ModelProvider[];
  dependencies?: Partial<JobDependencies>;
  /** Observes durable records after they reach disk; intended for auditing and crash tests. */
  onEffect?: (record: EffectRecord) => Promise<void>;
  /** Observes checkpoints only after their atomic file write has completed. */
  onCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => Promise<void>;
  /** Observes an effect's return and outcome before its done record is appended. */
  onEffectExecuted?: EffectExecuted;
};

export type JobTools = {
  tools: ToolDefinition[];
  tirion: ToolDefinition;
  agents: ReturnType<typeof createCrewAgents>;
};

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function exists(directory: string): Promise<boolean> {
  try {
    await access(directory);
    return true;
  } catch {
    return false;
  }
}

export function branchForIssue(issueKey: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(issueKey)) {
    throw new Error('Issue key is not safe for a branch name.');
  }
  return `crew/${issueKey}`;
}

export function checkpointPath(jobId: string, directory?: string): string {
  return path.join(directory ?? getRunDir('current'), `${jobId}.checkpoint.json`);
}

export function readReviewDecision(value: unknown): ReviewDecision {
  const candidate = object(value);
  const nested = object(candidate.content);
  const decision = typeof candidate.approved === 'boolean' ? candidate : nested;
  if (typeof decision.approved !== 'boolean' || typeof decision.reason !== 'string' || decision.reason.trim() === '') {
    return { approved: false, reason: 'Reviewer returned an invalid structured decision.' };
  }
  return { approved: decision.approved, reason: decision.reason };
}

export type SettlementFacts = {
  issueKey: string;
  branch: string;
  prNumber: string;
  checks: CheckResult;
  qualityGateOk: boolean;
  review: ReviewDecision;
  reviewValid: boolean;
};

export function settleJob(facts: SettlementFacts): JobResult {
  const base = { issueKey: facts.issueKey, branch: facts.branch, prNumber: facts.prNumber };
  if (!facts.checks.passed) return { ...base, status: 'dropped', reason: facts.checks.reason };
  if (!facts.qualityGateOk) return { ...base, status: 'left_open', reason: 'SonarQube quality gate is not OK.' };
  if (!facts.reviewValid) return { ...base, status: 'left_open', reason: 'Reviewer returned an invalid structured decision.' };
  if (!facts.review.approved) return { ...base, status: 'left_open', reason: `Reviewer rejected: ${facts.review.reason}` };
  return { ...base, status: 'merged', reason: 'All four merge conditions passed.' };
}

function defaultDependencies(config: Config, input: JobInput, options: JobOptions): JobDependencies {
  const directory = options.checkpointDir ?? getRunDir(input.runId);
  const githubConfig = githubConfigFrom(config);
  return {
    repositoryDir: options.repositoryDir ?? process.cwd(),
    worktreeDir: options.worktreeDir ?? path.join(directory, 'worktrees', input.issueKey),
    projectKey: options.projectKey ?? config.sonarProjectKey,
    repositoryUrl: `https://github.com/${config.githubOwner}/${config.githubRepo}`,
    baseBranch: options.baseBranch ?? defaultNightlyBranch(),
    runTirion,
    runPrepareCommand,
    runTests,
    checkDiffLimits,
    checkChangedFiles,
    addWorktree,
    createWorktree,
    fetchNightlyBranch: (branch, timeoutMs, repositoryDir) => fetchNightlyBranch(branch, timeoutMs, repositoryDir, githubConfig),
    worktreeExists,
    removeWorktree,
    pruneWorktrees,
    getDiffStats,
    getDiff,
    branchExistsOnOrigin,
    getCommitSha,
    updatePullRequest: (prNumber, title, body, timeoutMs) => updatePullRequest(prNumber, title, body, timeoutMs, githubConfig),
    commit,
    push: (branch, timeoutMs, cwd) => push(branch, timeoutMs, cwd, githubConfig),
    findPullRequest: (branch, timeoutMs) => findPullRequest(branch, timeoutMs, githubConfig),
    openPullRequest: (branch, title, body, timeoutMs, baseBranch) => openPullRequest(branch, title, body, timeoutMs, baseBranch, githubConfig),
    mergePullRequest: (prNumber, timeoutMs) => mergePullRequest(prNumber, timeoutMs, githubConfig),
    getQualityGateStatus: (projectKey, prNumber, timeoutMs) => getQualityGateDetails(projectKey, prNumber, timeoutMs, config),
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    gatePolls: 60,
    gateIntervalMs: 60_000,
    timeoutMs: 300_000,
    prepareTimeoutMs: config.prepareTimeoutMs,
    ...options.dependencies,
  };
}

function readCheck(value: unknown): CheckResult {
  const check = object(value);
  return {
    passed: check.passed === true,
    testsPassed: check.testsPassed === true,
    files: typeof check.files === 'number' ? check.files : 0,
    lines: typeof check.lines === 'number' ? check.lines : 0,
    reason: text(check.reason) || 'Local checks failed.',
    diff: text(check.diff),
  };
}

function readPublish(value: unknown): PublishResult {
  const publish = object(value);
  if (text(publish.prNumber) === '' && publish.nothingToPublish !== true) throw new Error('Publish returned no pull request number.');
  return {
    branch: text(publish.branch),
    prNumber: text(publish.prNumber),
    createdPullRequest: publish.createdPullRequest === true,
    prState: publish.prState === 'merged' || publish.prState === 'closed' ? publish.prState : 'open',
    prUrl: typeof publish.prUrl === 'string' ? publish.prUrl : null,
    prUpdatedAt: typeof publish.prUpdatedAt === 'string' ? publish.prUpdatedAt : null,
    ...(publish.nothingToPublish === true ? { nothingToPublish: true } : {}),
  };
}

function validReview(value: unknown): boolean {
  const candidate = object(value);
  return typeof candidate.approved === 'boolean' && text(candidate.reason).trim() !== '';
}

function pullRequestState(pr: PullRequest): PullRequestState {
  if (pr.merged_at != null) return 'merged';
  return pr.state === 'closed' ? 'closed' : 'open';
}

function asPullRequest(value: PullRequest | string | null): PullRequest | null {
  if (value === null) return null;
  if (typeof value === 'string') return { number: Number(value), title: '', state: 'open', merged_at: null, head: { ref: '' } };
  return value;
}

async function prepareWorktree(deps: JobDependencies, input: JobInput): Promise<void> {
  const branch = branchForIssue(input.issueKey);
  if (await deps.worktreeExists(deps.worktreeDir, deps.timeoutMs, deps.repositoryDir)) return;
  await deps.fetchNightlyBranch(deps.baseBranch, deps.timeoutMs, deps.repositoryDir);
  await removeLeftoverWorktree(deps, input);
  try {
    await deps.addWorktree(branch, deps.worktreeDir, deps.timeoutMs, deps.repositoryDir);
  } catch (error) {
    if (await deps.worktreeExists(deps.worktreeDir, deps.timeoutMs, deps.repositoryDir)) return;
    await removeLeftoverWorktree(deps, input);
    await deps.createWorktree(branch, deps.worktreeDir, `origin/${deps.baseBranch}`, deps.timeoutMs, deps.repositoryDir);
    await logEvent(input.runId, input.issueKey, 'pick', `Created new branch after add failed: ${errorText(error)}`);
  }
}

async function removeLeftoverWorktree(deps: JobDependencies, input: JobInput): Promise<void> {
  if (!await deps.worktreeExists(deps.worktreeDir, deps.timeoutMs, deps.repositoryDir)) {
    await deps.pruneWorktrees(deps.timeoutMs, deps.repositoryDir);
    await rm(deps.worktreeDir, { recursive: true, force: true });
    return;
  }
  await deps.removeWorktree(deps.worktreeDir, deps.timeoutMs, deps.repositoryDir);
  await logEvent(input.runId, input.issueKey, 'pick', 'Removed worktree after settlement.');
}

async function commitAndPush(deps: JobDependencies, input: JobInput, effect: OutsideEffect): Promise<void> {
  const branch = branchForIssue(input.issueKey);
  // Always replay the effect records. Returning merely because a remote branch
  // exists would leave an intent-only push ledger after the branch had been
  // inspected, and would skip reconciliation of an interrupted commit.
  let remoteBranch: boolean | undefined;
  const remoteExists = async (): Promise<boolean> => {
    remoteBranch ??= await deps.branchExistsOnOrigin(branch, deps.timeoutMs, deps.repositoryDir);
    return remoteBranch;
  };
  const commitChange = async (): Promise<void> => {
    if (await remoteExists()) return;
    if ((await deps.getDiffStats(deps.timeoutMs, deps.worktreeDir)).files > 0) {
      await deps.commit(`Fix SonarQube issue ${input.issueKey}`, deps.timeoutMs, deps.worktreeDir);
    }
  };
  await effect('commit', commitChange, commitChange);
  const pushChange = () => deps.push(branch, deps.timeoutMs, deps.worktreeDir);
  const reconcilePush = async (): Promise<void> => {
    if (!await remoteExists()) {
      await pushChange();
      remoteBranch = true;
    }
  };
  await effect('push', reconcilePush, reconcilePush);
}

async function publishChange(deps: JobDependencies, input: JobInput, effect: OutsideEffect): Promise<PublishResult> {
  const branch = branchForIssue(input.issueKey);
  const existing = asPullRequest(await deps.findPullRequest(branch, deps.timeoutMs));
  if (existing === null) await commitAndPush(deps, input, effect);
  const findExisting = () => deps.findPullRequest(branch, deps.timeoutMs);
  const open = async (): Promise<string> => {
    const found = asPullRequest(await findExisting());
    if (found !== null) return String(found.number);
    try {
      return await deps.openPullRequest(
        branch,
        `Fix SonarQube issue ${input.issueKey}`,
        `${input.instruction}\n\nCreated by Night Shift Crew. Tests, diff limits, SonarQube, and an independent reviewer are checked before merge into ${deps.baseBranch}.`,
        deps.timeoutMs,
        deps.baseBranch,
      );
    } catch (error) {
      if (!isNothingToPublish(error)) throw error;
      return NOTHING_TO_PUBLISH;
    }
  };
  const prNumber = await effect('open_pull_request', open, open);
  if (prNumber === NOTHING_TO_PUBLISH) {
    return { branch, prNumber: '', createdPullRequest: false, prState: 'open', prUrl: null, prUpdatedAt: null, nothingToPublish: true };
  }
  const pr = existing ?? asPullRequest(await findExisting());
  return {
    branch, prNumber, createdPullRequest: pr?.number === undefined ? true : Number(pr.number) !== Number(prNumber),
    prState: pr === null ? 'open' : pullRequestState(pr), prUrl: pr?.html_url ?? `${deps.repositoryUrl}/pull/${prNumber}`,
    prUpdatedAt: pr?.updated_at ?? deps.now?.().toISOString() ?? new Date().toISOString(),
  };
}

async function mergeChange(deps: JobDependencies, input: JobInput, prNumber: string): Promise<void> {
  const pr = asPullRequest(await deps.findPullRequest(branchForIssue(input.issueKey), deps.timeoutMs));
  if (pr?.merged_at != null) return;
  await deps.mergePullRequest(prNumber, deps.timeoutMs);
}

async function checkChange(config: Config, deps: JobDependencies, input: JobInput): Promise<CheckResult> {
  const prepared = config.prepareCommand === undefined || await deps.runPrepareCommand(config.prepareCommand, deps.prepareTimeoutMs, deps.worktreeDir);
  const testsPassed = prepared && await deps.runTests(deps.timeoutMs, deps.worktreeDir);
  const diff = await deps.checkDiffLimits(config.maxFilesPerChange, config.maxLinesPerChange, deps.timeoutMs, deps.worktreeDir);
  let allowedFiles = false;
  let reason = '';
  try {
    allowedFiles = await deps.checkChangedFiles(deps.timeoutMs, deps.worktreeDir);
    if (allowedFiles && (await deps.getDiffStats(deps.timeoutMs, deps.worktreeDir)).files === 0) {
      allowedFiles = false;
      reason = 'Tirion produced no changes.';
    }
  } catch (error) {
    reason = errorText(error);
  }
  if (!prepared) reason = 'Worktree preparation command failed.';
  else if (!testsPassed) reason = 'Target tests failed.';
  else if (diff.binaryFiles !== undefined) reason = `Binary file changes are not allowed: ${diff.binaryFiles.join(', ')}.`;
  else if (!diff.withinLimits) reason = `Diff exceeds limits: ${diff.files} files, ${diff.lines} changed lines.`;
  
  // Check scope: ensure changes are only to the named file
  let extraFiles: string[] = [];
  let scopePassed = true;
  try {
    const gitArgs = ['diff', '--cached', '--name-only'];
    const { stdout } = await execFileImpl('git', gitArgs, { 
      timeout: deps.timeoutMs, 
      ...(deps.worktreeDir === undefined ? {} : { cwd: deps.worktreeDir }) 
    });
    const changedFiles = stdout.split('\n').filter(Boolean);
    const scopeCheck = checkChangeScope(input, changedFiles);
    
    if (!scopeCheck.withinScope) {
      reason = `${reason === 'Local checks passed.' || reason === '' ? '' : `${reason}; `}${scopeCheck.reason}`;
      extraFiles = scopeCheck.extraFiles;
      scopePassed = false;
    }
  } catch (checkingError) {
    console.warn(`Scope check failed: ${checkingError instanceof Error ? checkingError.message : String(checkingError)}`);
  }

  const diffText = await deps.getDiff(deps.timeoutMs, deps.worktreeDir);
  return { passed: prepared && testsPassed && diff.withinLimits && allowedFiles && scopePassed && diff.binaryFiles === undefined, testsPassed, files: diff.files, lines: diff.lines, reason: reason || 'Local checks passed.', diff: diffText, extraFiles: extraFiles.length === 0 ? undefined : extraFiles };

}

function checkChangeScope(input: JobInput, changedFiles: string[]): { withinScope: boolean; reason: string; extraFiles: string[] } {
  const namedFile = input.file;
  
  // If only the named file changed, it's within scope
  if (changedFiles.length === 1 && changedFiles[0] === namedFile) {
    return { withinScope: true, reason: 'Single file change within scope.', extraFiles: [] };
  }
  
  // If multiple files changed, check if they all fix the same Sonar rule
  // For now, we'll be strict and only allow changes to the named file
  const extraFiles = changedFiles.filter(file => file !== namedFile);
  
  if (extraFiles.length === 0) {
    return { withinScope: true, reason: 'All changes within scope.', extraFiles: [] };
  }
  
  // For now, be strict: only allow changes to the named file
  return { 
    withinScope: false, 
    reason: `Changed files outside the named file: ${extraFiles.join(', ')}`, 
    extraFiles: extraFiles 
  };
}

export async function waitForGate(deps: JobDependencies, input: JobInput, value: unknown): Promise<{ passed: boolean; status: QualityGateStatus | null; readAt: string | null }> {
  const publish = readPublish(value);
  if (publish.prState === 'merged') return { passed: true, status: null, readAt: null };
  const now = deps.now ?? (() => new Date());
  const updatedAt = publish.prUpdatedAt === null ? Number.NaN : Date.parse(publish.prUpdatedAt);
  const lastUpdated = Number.isFinite(updatedAt) ? updatedAt : now().getTime();
  const deadline = lastUpdated + (deps.gateNotReadyTimeoutMs ?? NOT_READY_GATE_TIMEOUT_MS);
  let latest: QualityGateStatus | null = null;
  let readAt: string | null = null;
  for (let poll = 0; poll < deps.gatePolls; poll += 1) {
    const observation = await deps.getQualityGateStatus(deps.projectKey, publish.prNumber, deps.timeoutMs);
    latest = typeof observation === 'object' ? observation.status : observation === true ? 'OK' : observation === false ? 'NOT_READY' : observation;
    readAt = typeof observation === 'object' ? observation.readAt : now().toISOString();
    if (latest === 'OK') return { passed: true, status: latest, readAt };
    if (latest === 'ERROR') {
      await logEvent(input.runId, input.issueKey, 'gate', 'SonarQube quality gate is ERROR; stopping without further polling.');
      return { passed: false, status: latest, readAt };
    }
    if (now().getTime() >= deadline) {
      await logEvent(input.runId, input.issueKey, 'gate', `SonarQube quality gate remained NOT_READY for ${(deps.gateNotReadyTimeoutMs ?? NOT_READY_GATE_TIMEOUT_MS) / 60_000} minutes after the pull request was last updated.`);
      return { passed: false, status: latest, readAt };
    }
    if (poll + 1 < deps.gatePolls) await deps.sleep(deps.gateIntervalMs);
  }
  await logEvent(input.runId, input.issueKey, 'gate', 'Quality gate did not pass before the polling deadline.');
  return { passed: false, status: latest, readAt };
}

function parseJsonText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return null; }
}

function parseReviewText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return parseModelJson(value); } catch { return null; }
}

export function readTirionResult(value: unknown): TirionResult | null {
  const output = object(value);
  for (const candidate of output.toolResults === undefined ? [] : Array.isArray(output.toolResults) ? output.toolResults : []) {
    const result = object(candidate);
    if (result.name === 'run_tirion' && result.ok === true) {
      const content = object(parseJsonText(result.content));
      if (typeof content.exitCode === 'number' && typeof content.summary === 'string' && typeof content.sessionId === 'string') {
        return { exitCode: content.exitCode, summary: content.summary, sessionId: content.sessionId };
      }
    }
  }
  return null;
}

export type EffectRecord = {
  timestamp: string;
  runId: string;
  issueKey: string;
  step: string;
  outcome: string;
  detail?: string;
  value?: unknown;
};

export type EffectRecorder = (step: string, outcome: string, detail?: string) => Promise<void>;
export type OutsideEffect = <T>(name: string, execute: () => Promise<T>, reconcile?: () => Promise<T>) => Promise<T>;
export type EffectExecuted = (record: EffectRecord) => Promise<void>;

export function durableOutsideEffect(
  effectsPath: string,
  input: JobInput,
  observe: (record: EffectRecord) => Promise<void> = async () => {},
  executed: EffectExecuted = async () => {},
): OutsideEffect {
  const loaded = readJsonlFile<EffectRecord>(effectsPath).then((records) => new Map(
    records.filter((record) => record.step === 'effect' && record.runId === input.runId && record.issueKey === input.issueKey)
      .map((record) => [record.detail ?? '', record]),
  ));
  return async <T>(name: string, execute: () => Promise<T>, reconcile?: () => Promise<T>): Promise<T> => {
    const records = await loaded;
    const previous = records.get(name);
    if (previous?.outcome === 'done' && reconcile === undefined) return previous.value as T;
    if (previous === undefined) {
      const intent: EffectRecord = {
        timestamp: new Date().toISOString(), runId: input.runId, issueKey: input.issueKey,
        step: 'effect', outcome: 'intent', detail: name,
      };
      await appendJsonlLine(effectsPath, intent);
      await observe(intent);
      records.set(name, intent);
    }
    const value = await (previous === undefined ? execute() : (reconcile ?? execute)());
    const done: EffectRecord = {
      timestamp: new Date().toISOString(), runId: input.runId, issueKey: input.issueKey,
      step: 'effect', outcome: 'done', detail: name, value,
    };
    // This audit hook observes the real effect before its completion record. A
    // crash hook may never return; production observers persist any needed audit.
    await executed(done);
    if (previous?.outcome !== 'done') await appendJsonlLine(effectsPath, done);
    await observe(done);
    records.set(name, done);
    return value;
  };
}

function effectRecorder(
  effectsPath: string,
  input: JobInput,
  observe: (record: EffectRecord) => Promise<void> = async () => {},
): EffectRecorder {
  const recorded = readJsonlFile<EffectRecord>(effectsPath).then((records) => new Set(
    records.filter((record) => record.runId === input.runId && record.issueKey === input.issueKey)
      .map((record) => `${record.step}:${record.outcome}:${record.detail ?? ''}`),
  ));
  return async (step, outcome, detail) => {
    const key = `${step}:${outcome}:${detail ?? ''}`;
    const existing = await recorded;
    if (existing.has(key)) return;
    const effect: EffectRecord = {
      timestamp: new Date().toISOString(), runId: input.runId, issueKey: input.issueKey, step, outcome,
      ...(detail === undefined ? {} : { detail }),
    };
    await appendJsonlLine(effectsPath, effect);
    existing.add(key);
    await observe(effect);
  };
}

export type ToolContext = {
  config: Config;
  input: JobInput;
  deps: JobDependencies;
  record: EffectRecorder;
  effect?: OutsideEffect;
  effectsPath: string;
  evidence?: EvidenceBundle;
  evidenceDirectory?: string;
};

function jobTool(name: string, description: string, inputSchema: JsonObject, execute: (value: JsonObject) => Promise<JsonObject>, idempotent = true): ToolDefinition {
  return tool({
    name,
    description,
    inputSchema,
    annotations: { idempotent },
    execute: async (value: JsonObject) => execute(value),
  });
}

function runTool(name: string, context: ToolContext, execute: () => Promise<JsonObject>, idempotent = true): ToolDefinition {
  return jobTool(name, `Run the Night Shift Crew ${name} step.`, { type: 'object', properties: {}, additionalProperties: false }, async () => {
    const result = await execute();
    await context.record(name, text(result.outcome) || 'succeeded');
    return result;
  }, idempotent);
}

export function createJobTools(context: ToolContext, providers?: readonly ModelProvider[]): JobTools {
  const { config, input, deps, record } = context;
  const evidence = context.evidence ?? initialEvidence(input, deps.baseBranch, config.reviewerModel, config.reviewerModelMaker);
  evidence.tests.prepareCommand = config.prepareCommand ?? null;
  const evidenceDirectory = context.evidenceDirectory ?? path.dirname(context.effectsPath);
  const save = async (): Promise<void> => saveEvidence(evidenceDirectory, evidence);
  const effect: OutsideEffect = context.effect ?? (async (_name, execute) => execute());
  const promptFile = path.join(path.dirname(context.effectsPath), `${input.issueKey}.tirion-prompt.txt`);
  const tirion = jobTool('run_tirion', 'Have Tirion make the requested fix in its isolated worktree. This is the only code-changing operation.', {
    instruction: 'string', file: 'string', branch: 'string',
  }, async (value) => {
    const instruction = text(value.instruction);
    if (instruction.trim() === '' || text(value.file) !== input.file || text(value.branch) !== branchForIssue(input.issueKey)) {
      throw new Error('Tirion task must retain the selected issue file and branch.');
    }
    const prompt = `Work only in the current worktree on branch ${branchForIssue(input.issueKey)}.\n${instruction}\n`;
    await writeFile(promptFile, prompt, 'utf8');
    const execute = () => deps.runTirion(promptFile, deps.timeoutMs, deps.worktreeDir);
    const result = await effect('tirion', execute, async () => {
      if ((await deps.getDiffStats(deps.timeoutMs, deps.worktreeDir)).files === 0) return execute();
      return { exitCode: 0, summary: 'Recovered file changes from the interrupted Tirion run.', sessionId: '' };
    });
    evidence.tirion = { sessionId: result.sessionId || null, summary: result.summary };
    await save();
    await record('fix', result.exitCode === 0 ? 'succeeded' : 'failed', result.summary);
    if (result.exitCode !== 0) throw new Error(`Tirion failed with exit code ${result.exitCode}.`);
    if ((await deps.getDiffStats(deps.timeoutMs, deps.worktreeDir)).files === 0) {
      throw new Error('Tirion produced no file changes.');
    }
    return { ...result, branch: branchForIssue(input.issueKey), file: input.file };
  }, false);
  const agents = createCrewAgents(config, tirion, (role, id) => {
    if (providers === undefined) return undefined;
    const provider = providers.find((candidate) => candidate.id === id);
    if (provider === undefined) throw new Error(`No model provider supplied for ${role}.`);
    return provider;
  });
  const pick = runTool('pick', context, async () => {
    const prepare = () => prepareWorktree(deps, input);
    await effect('worktree', prepare, prepare);
    return { issueKey: input.issueKey, branch: branchForIssue(input.issueKey), file: input.file, instruction: input.instruction, outcome: 'succeeded' };
  });
  const check = jobTool('check', 'Run target tests and enforce diff and changed-file limits.', {
    fix: { type: 'object' },
  }, async (value) => {
    // A recovered agent may correctly conclude from the existing diff without
    // issuing the same model tool call again. Only a durable done record can
    // stand in for that result; an interrupted intent still fails closed.
    const tirionResult = readTirionResult(value.fix) ?? await effect('tirion', async (): Promise<TirionResult> => {
      throw new Error('Fix did not produce a successful Tirion tool result.');
    });
    if (tirionResult.exitCode !== 0) throw new Error('Fix did not produce a successful Tirion tool result.');
    const result = await checkChange(config, deps, input);
    evidence.diff = { files: result.files, changedLines: result.lines };
    evidence.changedFiles = result.extraFiles ?? null;
    evidence.tests = { command: 'npm test', prepareCommand: config.prepareCommand ?? null, passed: result.testsPassed, detail: result.reason };
    await save();
    await record('check', 'succeeded');
    return { ...result, outcome: 'succeeded' };
  });
  const publish = runTool('publish', context, async () => {
    const result = await publishChange(deps, input, effect);
    evidence.pullRequest = { number: result.nothingToPublish === true ? null : Number(result.prNumber), url: result.prUrl, head: result.branch, base: deps.baseBranch };
    evidence.commitSha = await deps.getCommitSha?.(deps.timeoutMs, deps.worktreeDir) ?? null;
    await save();
    return { ...result, outcome: result.nothingToPublish === true ? NOTHING_TO_PUBLISH : 'succeeded' };
  });
  const gate = jobTool('gate', 'Poll the SonarQube pull-request quality gate until it passes or the polling deadline expires.', {
    publish: { type: 'object' },
  }, async (value) => {
    const publish = readPublish(value.publish);
    const result = publish.nothingToPublish === true
      ? { passed: false, status: null, readAt: null }
      : await waitForGate(deps, input, value.publish);
    evidence.qualityGate = { status: result.status, readAt: result.readAt };
    await save();
    await record('gate', 'succeeded', result.status ?? 'not read');
    return { ...result, outcome: 'succeeded' };
  });
  const settle = jobTool('settle', 'Apply all four merge conditions and settle the pull request.', {
    checks: { type: 'object' }, prNumber: { type: ['string', 'null'] }, prState: { type: ['string', 'null'] }, nothingToPublish: { type: ['boolean', 'null'] }, qualityGateOk: { type: ['boolean', 'null'] }, review: { type: ['object', 'string', 'null'] },
  }, async (value) => {
    const checks = readCheck(value.checks);
    const review = parseReviewText(value.review);
    const reviewed = readReviewDecision(review);
    Object.assign(evidence.reviewer, reviewEvidence(reviewed, checks.passed && validReview(review)));
    const result = value.nothingToPublish === true
      ? { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: `${NOTHING_TO_PUBLISH}: ${branchForIssue(input.issueKey)} has no commits ahead of ${deps.baseBranch}.` }
      : text(value.prState) === 'merged'
      ? { status: 'merged' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), prNumber: text(value.prNumber), reason: 'Pull request was already merged.' }
      : settleJob({
      issueKey: input.issueKey,
      branch: branchForIssue(input.issueKey),
      prNumber: text(value.prNumber),
      checks,
      qualityGateOk: value.qualityGateOk === true,
      review: reviewed,
      reviewValid: checks.passed && validReview(review),
    });
    if (checks.passed) await record('review', validReview(review) ? (object(review).approved === true ? 'approved' : 'rejected') : 'failed');
    if (result.status === 'merged') {
      await effect('merge', () => mergeChange(deps, input, result.prNumber ?? ''));
    }
    evidence.outcome = result.status;
    evidence.reason = result.reason;
    await save();
    await effect('cleanup', () => removeLeftoverWorktree(deps, input));
    await save();
    await record('settle', result.status, result.reason);
    await logEvent(input.runId, input.issueKey, 'settle', `${result.status}: ${result.reason}`);
    return { ...result, prNumber: result.prNumber ?? null };
  });
  return { tools: [tirion, pick, check, publish, gate, settle], tirion, agents };
}

export function defineJobWorkflow(jobTools: JobTools): AgentWorkflow {
  const byName = (name: string): ToolDefinition => {
    const definition = jobTools.tools.find((candidate) => candidate.name === name);
    if (definition === undefined) throw new Error(`Missing job tool ${name}.`);
    return definition;
  };
  return defineWorkflow({
    id: 'night-shift-job',
    name: 'One SonarQube issue',
    outputNodeId: 'settle',
    steps: [
      inputStep(),
      toolStep('pick', byName('pick'), { arguments: {} }),
      agentStep('fix', jobTools.agents.fixer, {
        input: 'Issue {{input.issueKey}} in {{input.file}} on {{nodes.pick.content.branch}}.\n{{input.instruction}}',
        config: { timeout: 600_000 },
      }),
      toolStep('check', byName('check'), { arguments: { fix: '{{nodes.fix}}' } }),
      toolStep('publish', byName('publish'), { arguments: {} }),
      toolStep('gate', byName('gate'), { arguments: { publish: '{{nodes.publish.content}}' }, config: { timeout: 7_200_000 } }),
      agentStep('review', jobTools.agents.reviewer, {
        input: 'Issue: {{input}}\nTest result: {{nodes.check.content.reason}}\nActual diff:\n{{nodes.check.content.diff}}\nBranch and PR: {{nodes.publish.content}}\nSonarQube passed: {{nodes.gate.content.passed}}',
        config: { timeout: 600_000 },
      }),
      toolStep('settle', byName('settle'), { arguments: {
        prNumber: '{{nodes.publish.content.prNumber}}', prState: '{{nodes.publish.content.prState}}', nothingToPublish: '{{nodes.publish.content.nothingToPublish}}', checks: '{{nodes.check.content}}',
        qualityGateOk: '{{nodes.gate.content.passed}}', review: '{{nodes.review.content}}',
      } }),
    ],
    edges: [
      workflowEdge('input', 'pick'), workflowEdge('pick', 'fix'), workflowEdge('fix', 'check'),
      workflowEdge('check', 'publish', { condition: { path: 'output.content.passed', equals: true } }),
      workflowEdge('check', 'settle', { condition: { path: 'output.content.passed', equals: false } }),
      workflowEdge('publish', 'gate'), workflowEdge('gate', 'review'), workflowEdge('review', 'settle'),
    ],
  }).workflow;
}

export function readJobResult(value: unknown): JobResult {
  const candidate = object(value);
  if (candidate.name === 'settle' && candidate.ok === true) return readJobResult(candidate.content);
  if (candidate.status !== 'merged' && candidate.status !== 'left_open' && candidate.status !== 'dropped') {
    throw new Error('Job workflow returned no settlement result.');
  }
  const prNumber = text(candidate.prNumber);
  return {
    status: candidate.status, issueKey: text(candidate.issueKey), branch: text(candidate.branch), reason: text(candidate.reason),
    ...(prNumber === '' ? {} : { prNumber }),
  };
}

export async function saveCheckpoint(
  directory: string,
  jobId: string,
  input: JobInput,
  event: AgentWorkflowStreamEvent,
  result?: JobResult,
  observe: (checkpoint: AgentWorkflowCheckpoint) => Promise<void> = async () => {},
): Promise<void> {
  if (event.kind !== 'workflow.checkpointed' || event.checkpoint === undefined) return;
  const saved: JobCheckpoint = {
    version: 1, jobId, input, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint,
    timestamp: new Date().toISOString(), ...(result === undefined ? {} : { result }),
  };
  await writeJsonFile(checkpointPath(jobId, directory), saved);
  const evidence = await readEvidence(directory, input, defaultNightlyBranch(), '', '');
  evidence.checkpoints[checkpointEvidenceKey(event.checkpoint)] = event.checkpoint.createdAt;
  await saveEvidence(directory, evidence);
  await observe(event.checkpoint);
}

function checkpointEvidenceKey(checkpoint: AgentWorkflowCheckpoint): string {
  return `${checkpoint.phase}:${checkpoint.superstep}:${checkpoint.id}`;
}

function finalResult(saved: JobCheckpoint): JobResult | undefined {
  if (saved.result !== undefined) return saved.result;
  if (saved.checkpoint.phase !== 'finished') return undefined;
  const settlement = object(object(saved.checkpoint.state.nodes).settle);
  return settlement.status === undefined ? undefined : readJobResult(settlement);
}

function responseText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '').join('');
}

function reviewerDecision(response: { content: unknown; toolCalls?: readonly unknown[] }): ReviewDecision {
  if (response.toolCalls !== undefined && response.toolCalls.length > 0) throw new Error('Reviewer returned tool calls instead of a JSON decision.');
  const decision = parseModelJson(responseText(response.content));
  if (!validReview(decision)) throw new Error('Reviewer returned an invalid structured decision.');
  return readReviewDecision(decision);
}

function retryMalformedReviewer(provider: ModelProvider): ModelProvider {
  return {
    ...provider,
    // Omega synthesizes a stream from generate when stream is absent. One
    // validation point therefore covers both streaming and non-streaming runs.
    stream: undefined,
    generate: async (request) => {
      let retryMessages = request.messages;
      let lastError = 'Reviewer returned an invalid structured decision.';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await provider.generate({ ...request, messages: retryMessages, tools: [] });
        try {
          const decision = reviewerDecision(response);
          return { ...response, content: JSON.stringify(decision), toolCalls: undefined };
        } catch (error) {
          lastError = errorText(error);
          if (attempt === 0) {
            retryMessages = [...request.messages,
              { role: 'assistant', content: response.content },
              { role: 'user', content: 'Your answer was not a valid review decision. Answer with raw JSON only: {"approved":true|false,"reason":"one specific reason"}. No Markdown fence or other text.' },
            ];
          }
        }
      }
      const reason = `Reviewer answer remained malformed after one retry: ${lastError}`;
      return { content: JSON.stringify({ approved: false, reason }) };
    },
  };
}

function runnerFor(
  jobTools: JobTools,
  providers: readonly ModelProvider[],
  journal: FileOmegaDurableTaskJournalStore,
  journalRunId: string,
  onEvent: (event: AgentWorkflowStreamEvent) => Promise<void>,
): AgentWorkflowRunner {
  const registry = new ToolRegistry({ validateInput: true });
  for (const definition of jobTools.tools) registry.register(definition);
  const providerRegistry = new ProviderRegistry();
  for (const provider of providers) providerRegistry.register(provider.id === 'crew-reviewer' ? retryMalformedReviewer(provider) : provider);
  const runtime = new OmegaRuntime({ tools: registry, providers: providerRegistry, journal: { store: journal, runId: journalRunId } });
  return new AgentWorkflowRunner({
    runtime,
    agents: jobTools.agents.all.map((agent) => agent.spec),
    onEvent,
    stepHooks: {
      // An agent call's inner journal must not outlive its physical attempt: Omega
      // intentionally refuses a persisted `started` call. The outer workflow journal
      // and effects.jsonl provide durable replay/reconciliation across process deaths.
      agentRunOptions: ({ workflowRunId, node }) => ({
        journal: {
          store: new InMemoryOmegaDurableTaskJournalStore(),
          runId: `${journalRunId}:${workflowRunId}:${node.id}:${randomUUID()}`,
        },
      }),
    },
  });
}

export async function runJob(config: Config, input: JobInput, options: JobOptions = {}): Promise<JobExecution> {
  const branch = branchForIssue(input.issueKey);
  const directory = options.checkpointDir ?? getRunDir(input.runId);
  const effectsPath = options.effectsPath ?? path.join(directory, 'effects.jsonl');
  await mkdir(directory, { recursive: true });
  let saved: JobCheckpoint | undefined;
  let completed: JobResult | undefined;
  try { saved = await readJsonFile<JobCheckpoint>(checkpointPath(input.issueKey, directory)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Convert checkpoint read failures to dropped job results instead of throwing
      const result = { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: `Cannot resume job checkpoint: ${errorText(error)}` };
      return { result, resumed: false };
    }
  }
  
  // Check if this job has already failed twice on resume
  if (saved !== undefined && saved.result !== undefined && saved.result.status === 'dropped') {
    const result = { ...saved.result, reason: 'Failed twice; skipped' };
    return { result, resumed: true };
  }
  
  if (saved !== undefined) {
    if (JSON.stringify(saved.input) !== JSON.stringify(input)) {
      const result = { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: 'Checkpoint input does not match this job.' };
      return { result, resumed: false };
    }
    completed = finalResult(saved);
  }
  
  try {
    const evidence = await readEvidence(directory, input, options.baseBranch ?? defaultNightlyBranch(), config.reviewerModel, config.reviewerModelMaker);
    if (saved !== undefined) evidence.checkpoints[checkpointEvidenceKey(saved.checkpoint)] ??= saved.checkpoint.createdAt;
    const deps = defaultDependencies(config, input, options);
    evidence.pullRequest.base = deps.baseBranch;
    await saveEvidence(directory, evidence);
    const observeEffect = options.onEffect ?? (async () => {});
    const observeExecuted = options.onEffectExecuted ?? (async () => {});
    if (completed !== undefined) {
      await refreshEvidencePr(deps, input, effectsPath, evidence, completed, observeEffect, observeExecuted);
      return { result: completed, resumed: true };
    }
    const tools = createJobTools({
      config, input, deps, record: effectRecorder(effectsPath, input, observeEffect), evidence,
      effect: durableOutsideEffect(effectsPath, input, observeEffect, observeExecuted), effectsPath,
    }, options.providers);
    const workflow = defineJobWorkflow(tools);
    const providers = options.providers ?? tools.agents.providers;
    const journal = new FileOmegaDurableTaskJournalStore(path.join(directory, `${input.issueKey}.tool-journal.json`));
    let workflowRunId = saved?.workflowRunId;
    const runner = runnerFor(tools, providers, journal, `night-shift-job:${input.runId}:${input.issueKey}`, async (event) => {
      workflowRunId ??= event.workflowRunId;
      await saveCheckpoint(directory, input.issueKey, input, event, undefined, options.onCheckpoint);
      if (event.kind === 'workflow.step.started' || event.kind === 'workflow.step.finished') {
        await logEvent(input.runId, input.issueKey, event.nodeId ?? 'workflow', event.kind);
      }
    });
    const run = saved === undefined
      ? await runner.run(workflow, { input: { ...input, branch } })
      : await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint, ...(saved.workflowRunId === undefined ? {} : { runId: saved.workflowRunId }) });
    
    if (run.status !== 'succeeded') {
      const failed = run.steps.filter((step) => step.status === 'failed').map((step) => `${step.nodeId}: ${step.error ?? ''}`).join('; ');
      const result = { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: `Job workflow did not finish: ${run.status} ${run.statusReason ?? ''} ${failed}` };
      return { result, resumed: saved !== undefined };
    }
    
    const result = readJobResult(run.output);
    const checkpoint = run.checkpoints.at(-1);
    if (checkpoint === undefined || workflowRunId === undefined) {
      const result = { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: 'Job finished without a durable checkpoint.' };
      return { result, resumed: saved !== undefined };
    }
    for (const item of run.checkpoints) evidence.checkpoints[checkpointEvidenceKey(item)] = item.createdAt;
    await writeJsonFile(checkpointPath(input.issueKey, directory), {
      version: 1, jobId: input.issueKey, input, workflowRunId, checkpoint, timestamp: new Date().toISOString(), result,
    } satisfies JobCheckpoint);
    await saveEvidence(directory, evidence);
    await refreshEvidencePr(deps, input, effectsPath, evidence, result, observeEffect, observeExecuted);
    return { result, resumed: saved !== undefined, run };
  } catch (error) {
    // Any error inside the job execution should result in a dropped job, not a failed shift
    const reason = error instanceof Error ? error.message : String(error);
    const result = { status: 'dropped' as const, issueKey: input.issueKey, branch: branchForIssue(input.issueKey), reason: `Job execution error: ${reason}` };
    return { result, resumed: saved !== undefined };
  }
}

async function refreshEvidencePr(
  deps: JobDependencies,
  input: JobInput,
  effectsPath: string,
  evidence: EvidenceBundle,
  result: JobResult | undefined,
  observe: (record: EffectRecord) => Promise<void> = async () => {},
  executed: EffectExecuted = async () => {},
): Promise<void> {
  const prNumber = result?.prNumber ?? (evidence.pullRequest.number === null ? undefined : String(evidence.pullRequest.number));
  if (prNumber === undefined || prNumber === '' || deps.updatePullRequest === undefined) return;
  const title = `Fix SonarQube issue ${input.issueKey}`;
  const body = evidenceSummary(evidence);
  const update = async (): Promise<void> => { await deps.updatePullRequest?.(prNumber, title, body, deps.timeoutMs); };
  await durableOutsideEffect(effectsPath, input, observe, executed)('update_evidence', update, async () => {
    const existing = asPullRequest(await deps.findPullRequest(branchForIssue(input.issueKey), deps.timeoutMs));
    if (existing?.body !== body) await update();
  });
}
