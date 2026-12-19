import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { runAgent, type ModelProvider, type ModelUsage, type ToolDefinition } from '@future-agi/omega-core';
import type { Config } from './config.js';
import { createCrewAgents, createScoutAgent, selectSafeJobs, type NightJob } from './agents.js';
import { appendJsonlLine, readJsonFile, readJsonlFile, writeJsonFile } from './store.js';
import { logEvent, startHeartbeat, stopHeartbeat } from './nightlog.js';
import { runJob, type EffectRecord, type JobCheckpoint, type JobExecution, type JobInput, type JobOptions, type JobResult } from './job.js';
import { searchIssues, type SonarIssue } from './sonar.js';
import { crewIssueKeysWithPullRequests, githubConfigFrom, listCrewPullRequests, type PullRequest } from './github.js';
import { writeMorningReports, type LedgerEntry, type TokenUsage } from './report.js';
import { defaultNightlyDependencies, Nightly, readNightlyState, type NightlyDependencies } from './nightly.js';
import { parseModelJson } from './model-json.js';

export interface ShiftState {
  runId: string;
  startedAt: string;
  status: 'running' | 'finished' | 'failed';
  updatedAt: string;
  nightlyBranch?: string;
  error?: string;
}

export interface CrewDependencies {
  searchIssues: (projectKey: string) => Promise<SonarIssue[]>;
  listCrewPullRequests: () => Promise<PullRequest[]>;
  scout: (issues: readonly SonarIssue[], attemptedJobs: Set<string>) => Promise<NightJob[]>;
  runJob: (config: Config, input: JobInput, options?: JobOptions) => Promise<JobExecution>;
  jobOptions: (runId: string, input: JobInput) => JobOptions;
  now: () => Date;
  sleep: (milliseconds: number) => Promise<void>;
  rescanIntervalMs: number;
  record: RecordLedger;
  log: (runId: string, issueKey: string | null, step: string, outcome: string) => Promise<void>;
  nightly: Nightly;
}

export interface CrewOptions {
  runId?: string;
  runsDir?: string;
  providers?: readonly ModelProvider[];
  dependencies?: Partial<Omit<CrewDependencies, 'record'>> & {
    record?: (runId: string, entry: LedgerEntry) => Promise<void>;
    nightly?: Nightly;
    nightlyDependencies?: Partial<NightlyDependencies>;
    writeReports?: (runId: string, now?: Date, runDirectory?: string) => Promise<unknown>;
  };
}

type LedgerDraft = Omit<LedgerEntry, 'timestamp'>;
type RecordLedger = (runId: string, entry: LedgerDraft) => Promise<void>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runsDirectory(options: CrewOptions): string {
  return options.runsDir ?? path.join(process.cwd(), 'runs');
}

function currentPath(options: CrewOptions): string {
  return path.join(runsDirectory(options), 'current.json');
}

function ledgerPath(options: CrewOptions, runId: string): string {
  return path.join(runsDirectory(options), runId, 'ledger.jsonl');
}

async function readCurrent(options: CrewOptions): Promise<ShiftState | null> {
  try {
    const state = await readJsonFile<ShiftState>(currentPath(options));
    if (typeof state.runId !== 'string' || typeof state.startedAt !== 'string' || !['running', 'finished', 'failed'].includes(state.status)) {
      throw new Error('Current shift file is malformed.');
    }
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function currentShift(options: CrewOptions = {}): Promise<ShiftState | null> {
  return readCurrent(options);
}

function modelProviders(config: Config, supplied?: readonly ModelProvider[]): ModelProvider[] {
  if (supplied !== undefined) return [...supplied];
  const noEditing: ToolDefinition = { name: 'unused', description: 'Model setup does not edit code.', inputSchema: {}, execute: async () => ({}) };
  return createCrewAgents(config, noEditing).providers;
}

function responseContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '').join('');
}

export function rankedJobs(issues: readonly SonarIssue[], answer: string, excludedIssueKeys: Set<string> = new Set()): NightJob[] {
  const selected = selectSafeJobs(issues, 20, excludedIssueKeys);
  let parsed: unknown;
  try { parsed = parseModelJson(answer); } catch { return selected.jobs; }
  if (typeof parsed !== 'object' || parsed === null || !('ranked' in parsed) || !Array.isArray(parsed.ranked)) return selected.jobs;
  const rank = new Map<string, number>();
  for (const [index, item] of parsed.ranked.entries()) {
    if (typeof item === 'object' && item !== null && 'issueKey' in item && typeof item.issueKey === 'string' && !rank.has(item.issueKey)) rank.set(item.issueKey, index);
  }
  return [...selected.jobs].sort((left, right) => (rank.get(left.issueKey) ?? rank.size) - (rank.get(right.issueKey) ?? rank.size) || left.issueKey.localeCompare(right.issueKey));
}

function tokenUsage(usage: ModelUsage | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;
  const result: TokenUsage = {};
  for (const key of ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/** Observe real provider responses; Omega workflow checkpoints intentionally do not contain model usage. */
export function ledgerModelProvider(
  provider: ModelProvider,
  runId: string,
  issueKey: string | undefined,
  record: RecordLedger,
): ModelProvider {
  return {
    ...provider,
    generate: async (request) => {
      const response = await provider.generate(request);
      const tokens = tokenUsage(response.usage);
      if (tokens !== undefined) await record(runId, { kind: 'tokens', outcome: 'reported', ...(issueKey === undefined ? {} : { issueKey }), tokens });
      return response;
    },
  };
}

function defaultDependencies(config: Config, runId: string, options: CrewOptions): CrewDependencies {
  let nightly: Nightly;
  const sink = options.dependencies?.record ?? (async (id: string, entry: LedgerEntry) => appendJsonlLine(ledgerPath(options, id), entry));
  const clock = options.dependencies?.now ?? (() => new Date());
  const record: RecordLedger = async (id, entry) => sink(id, { ...entry, timestamp: clock().toISOString() });
  const overrides = { ...options.dependencies, record };
  const suppliedNightly = options.dependencies?.nightly;
  const nightlyDependencies = options.dependencies?.nightlyDependencies;
  return {
    searchIssues,
    listCrewPullRequests: () => listCrewPullRequests(30_000, githubConfigFrom(config)),
    scout: async (issues, attemptedJobs) => {
      const base = modelProviders(config, options.providers).find((candidate) => candidate.id === 'crew-scout');
      if (base === undefined) throw new Error('Missing scout model provider.');
      const provider = ledgerModelProvider(base, runId, undefined, record);
      const selected = selectSafeJobs(issues, 20, attemptedJobs);
      if (selected.jobs.length === 0) return [];
      const result = await runAgent(createScoutAgent(config, provider), JSON.stringify(selected), { providers: [provider] });
      const selectedKeys = new Set(selected.jobs.map((job) => job.issueKey));
      return rankedJobs(issues.filter((issue) => selectedKeys.has(issue.key)), responseContent(result.content), attemptedJobs);
    },
    runJob,
    jobOptions: (jobRunId, input) => ({
      checkpointDir: path.join(runsDirectory(options), jobRunId),
      effectsPath: path.join(runsDirectory(options), jobRunId, 'effects.jsonl'),
      baseBranch: nightly.branch,
      providers: modelProviders(config, options.providers).map((provider) => ledgerModelProvider(provider, jobRunId, input.issueKey, record)),
    }),
    now: clock,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    rescanIntervalMs: 60_000,
    log: logEvent,
    nightly: nightly = suppliedNightly ?? new Nightly(config, { ...defaultNightlyDependencies(config, runId, { runsDir: runsDirectory(options), now: clock }), ...nightlyDependencies }, path.join(runsDirectory(options), runId)),
    ...overrides,
  };
}

async function unfinishedCheckpoints(options: CrewOptions): Promise<JobCheckpoint[]> {
  let names: string[];
  try { names = await readdir(runsDirectory(options)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const pending: JobCheckpoint[] = [];
  for (const runId of names.sort((left, right) => left.localeCompare(right))) {
    let files: string[];
    try { files = await readdir(path.join(runsDirectory(options), runId)); } catch { continue; }
    for (const file of files.filter((name) => name.endsWith('.checkpoint.json')).sort((left, right) => left.localeCompare(right))) {
      const saved = await readJsonFile<JobCheckpoint>(path.join(runsDirectory(options), runId, file));
      if (saved.input?.runId !== runId || saved.checkpoint === undefined) throw new Error(`Checkpoint ${file} does not belong to run ${runId}.`);
      if (saved.result === undefined && saved.checkpoint.phase !== 'finished') pending.push(saved);
    }
  }
  return pending;
}

function checkpointLocation(saved: JobCheckpoint): string {
  return `${saved.input.issueKey}: ${saved.checkpoint.nextNodeIds.join(', ') || saved.checkpoint.phase}`;
}

async function writeState(options: CrewOptions, state: ShiftState): Promise<void> {
  await writeJsonFile(currentPath(options), state);
  await writeJsonFile(path.join(runsDirectory(options), state.runId, 'shift.json'), state);
}

async function resumePending(config: Config, options: CrewOptions, deps: CrewDependencies): Promise<void> {
  const pending = await unfinishedCheckpoints(options);
  for (const saved of pending) {
    const location = checkpointLocation(saved);
    await deps.record(saved.input.runId, { kind: 'resume', outcome: 'started', issueKey: saved.input.issueKey, location });
    await deps.log(saved.input.runId, saved.input.issueKey, 'resume', location);
    try {
      await executeJob(config, saved.input, options, deps);
      await deps.record(saved.input.runId, { kind: 'resume', outcome: 'finished', issueKey: saved.input.issueKey, location });
    } catch (error) {
      await deps.record(saved.input.runId, { kind: 'resume', outcome: 'failed', issueKey: saved.input.issueKey, location });
      throw error;
    }
  }
}

async function executeJob(config: Config, input: JobInput, options: CrewOptions, deps: CrewDependencies): Promise<JobResult> {
  await deps.record(input.runId, { kind: 'job', outcome: 'tried', issueKey: input.issueKey });
  try {
    const execution = await deps.runJob(config, input, deps.jobOptions(input.runId, input));
    const result = execution.result;
    await recordEffects(input.runId, options, deps);
    await deps.record(input.runId, { kind: 'job', outcome: result.status, issueKey: result.issueKey, reason: result.reason });
    if (result.status === 'merged') await deps.nightly.accepted(result.issueKey);
    return result;
  } catch (error) {
    const reason = errorText(error);
    await deps.record(input.runId, { kind: 'job', outcome: 'failed', issueKey: input.issueKey, reason });
    await deps.log(input.runId, input.issueKey, 'job', `failed: ${reason}`);
    throw error;
  }
}

async function recordEffects(runId: string, options: CrewOptions, deps: CrewDependencies): Promise<void> {
  const effects = await readJsonlFile<EffectRecord>(path.join(runsDirectory(options), runId, 'effects.jsonl'));
  for (const effect of effects) {
    if (effect.step === 'gate') await deps.record(runId, { kind: 'gate', outcome: effect.detail ?? 'not recorded', issueKey: effect.issueKey });
    if (effect.step === 'review') {
      await deps.record(runId, { kind: 'review', outcome: effect.outcome, issueKey: effect.issueKey, fixer: 'Fixer proposed the change', reviewer: effect.outcome === 'rejected' ? 'Rejected the proposed change; see the settlement reason.' : 'Approved the proposed change.' });
    }
  }
}

async function runShift(config: Config, options: CrewOptions, resumeOnly: boolean): Promise<string> {
  const existing = await readCurrent(options);
  const runId = options.runId ?? existing?.runId ?? randomUUID();
  const mutableOptions = { ...options, runId };
  const deps = defaultDependencies(config, runId, mutableOptions);
  const { record, now } = deps;
  const nightly = await readNightlyState(path.join(runsDirectory(mutableOptions), runId));
  if (nightly !== undefined && options.dependencies?.nightly === undefined) {
    const restoredDependencies = { ...defaultNightlyDependencies(config, runId, { runsDir: runsDirectory(mutableOptions), now }), ...options.dependencies?.nightlyDependencies };
    restoredDependencies.record = async (entry) => record(runId, entry);
    restoredDependencies.log = async (issueKey, step, outcome) => deps.log(runId, issueKey, step, outcome);
    deps.nightly = new Nightly(config, restoredDependencies, path.join(runsDirectory(mutableOptions), runId), nightly);
  }
  const state: ShiftState = { runId, startedAt: existing?.startedAt ?? now().toISOString(), status: 'running', updatedAt: now().toISOString(), nightlyBranch: deps.nightly.branch };
  const deadline = Date.parse(state.startedAt) + config.maxHours * 3_600_000;
  const heartbeat = startHeartbeat(runId, 5, runsDirectory(mutableOptions));
  try {
    await writeState(mutableOptions, state);
    if (existing === null) await record(runId, { kind: 'shift', outcome: 'started' });
    await deps.nightly.prepare();
    await deps.nightly.restoreAccepted(await readJsonlFile<LedgerEntry>(path.join(runsDirectory(mutableOptions), runId, 'ledger.jsonl')));
    
    // Restore attempted jobs
    const attemptedJobs = await readAttemptedJobs(path.join(runsDirectory(mutableOptions), runId));
    
    await resumePending(config, mutableOptions, deps);
    if (!resumeOnly && deps.nightly.snapshot.acceptedFixes - deps.nightly.snapshot.publishedAcceptedFixes >= 3) await deps.nightly.publish();
    if (!resumeOnly) await nightLoop(config, runId, mutableOptions, deps, deadline, attemptedJobs);
    await deps.nightly.publish();
    const finishedAt = deps.now().toISOString();
    await record(runId, { kind: 'shift', outcome: 'finished' });
    await writeState(mutableOptions, { ...state, status: 'finished', updatedAt: finishedAt });
    if (!resumeOnly) await (options.dependencies?.writeReports ?? writeMorningReports)(runId, deps.now(), path.join(runsDirectory(mutableOptions), runId));
    return runId;
  } catch (error) {
    const reason = errorText(error);
    await record(runId, { kind: 'crash', outcome: 'failed', location: 'Night loop; unfinished checkpoints remain available.', reason });
    await writeState(mutableOptions, { ...state, status: 'failed', updatedAt: deps.now().toISOString(), error: reason });
    await deps.log(runId, null, 'crash', reason);
    throw error;
  } finally {
    stopHeartbeat(heartbeat);
  }
}

async function nightLoop(config: Config, runId: string, options: CrewOptions, deps: CrewDependencies, deadline: number, attemptedJobs: Set<string>): Promise<void> {
  let consecutiveZeroScans = 0;
  while (deps.now().getTime() < deadline) {
    if (!await deps.nightly.budget()) return;
    const issues = await deps.searchIssues(config.sonarProjectKey);
    await deps.log(runId, null, 'scan', `Found ${issues.length} issues for project ${config.sonarProjectKey}.`);
    const existingPullRequests = await deps.listCrewPullRequests();
    const existingKeys = crewIssueKeysWithPullRequests(existingPullRequests);
    const withExistingPr = issues.filter((issue) => existingKeys.has(issue.key));
    if (withExistingPr.length > 0) await deps.log(runId, null, 'scan', `skipped ${withExistingPr.length} with an existing crew pull request`);
    const availableIssues = issues.filter((issue) => !existingKeys.has(issue.key));
    const skippedAsAlreadyTried = availableIssues.filter((issue) => attemptedJobs.has(issue.key) || deps.nightly.snapshot.acceptedIssueKeys.includes(issue.key)).length;
    for (const key of existingKeys) attemptedJobs.add(key);
    await writeAttemptedJobs(path.join(runsDirectory(options), runId), attemptedJobs);
    consecutiveZeroScans = issues.length === 0 ? consecutiveZeroScans + 1 : 0;
    if (consecutiveZeroScans >= 3) await deps.log(runId, null, 'scan', `WARNING: Found zero issues ${consecutiveZeroScans} times in a row for project ${config.sonarProjectKey}.`);
    const jobs = (await deps.scout(availableIssues, attemptedJobs)).filter((job) => !attemptedJobs.has(job.issueKey) && !existingKeys.has(job.issueKey) && !deps.nightly.snapshot.acceptedIssueKeys.includes(job.issueKey));
    await deps.log(runId, null, 'scan', `Selected ${jobs.length} jobs (${skippedAsAlreadyTried} skipped as already tried) from ${issues.length} issues.`);
    if (jobs.length === 0) {
      await deps.sleep(deps.rescanIntervalMs);
      continue;
    }
    for (const job of jobs) {
      if (deps.now().getTime() >= deadline) return;
      if (!await deps.nightly.budget()) return;
      attemptedJobs.add(job.issueKey);
      await writeAttemptedJobs(path.join(runsDirectory(options), runId), attemptedJobs);
      await executeJob(config, { ...job, runId: options.runId ?? 'current' }, options, deps);
    }
  }
}

export async function runNightShift(config: Config, options: CrewOptions = {}): Promise<void> {
  await runShift(config, options, false);
}

export async function resumeNightShift(config: Config, options: CrewOptions = {}): Promise<void> {
  await runShift(config, options, true);
}

// Functions to persist attempted jobs
async function readAttemptedJobs(directory: string): Promise<Set<string>> {
  try {
    const data = await readJsonFile<{ attemptedJobs: string[] }>(path.join(directory, 'attempted-jobs.json'));
    return new Set(data.attemptedJobs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
}

async function writeAttemptedJobs(directory: string, attemptedJobs: Set<string>): Promise<void> {
  await writeJsonFile(path.join(directory, 'attempted-jobs.json'), { attemptedJobs: Array.from(attemptedJobs) });
}

