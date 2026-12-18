import path from 'node:path';
import { appendJsonlLine, readJsonFile, writeJsonFile } from './store.js';
import { logEvent } from './nightlog.js';
import { branchExistsOnOrigin, createBranch, localBranchExists, push, remoteBranchSha } from './git.js';
import { findPullRequest, githubConfigFrom, openPullRequest, updatePullRequest, type PullRequest } from './github.js';
import { getQualityGateDetails, type QualityGateDetails } from './sonar.js';
import type { Config } from './config.js';
import type { LedgerEntry } from './report.js';

export interface NightlyState {
  branch: string;
  prNumber: string | null;
  prUrl: string | null;
  acceptedFixes: number;
  publishedAcceptedFixes: number;
  acceptedIssueKeys: string[];
  budgetStopReason: string | null;
  baseBranchSha: string | null;
  baseBranchMovement: string | null;
}

export interface NightlyDependencies {
  repositoryDir: string;
  localBranchExists: typeof localBranchExists;
  createBranch: typeof createBranch;
  branchExistsOnOrigin: typeof branchExistsOnOrigin;
  remoteBranchSha: typeof remoteBranchSha;
  push: typeof push;
  findPullRequest: (branch: string, timeoutMs: number) => Promise<PullRequest | null>;
  openPullRequest: (branch: string, title: string, body: string, timeoutMs: number, base: string) => Promise<string>;
  updatePullRequest: (prNumber: string, title: string, body: string, timeoutMs: number) => Promise<void>;
  getQualityGate: (projectKey: string, prNumber: string, timeoutMs: number) => Promise<QualityGateDetails>;
  record: (entry: Omit<LedgerEntry, 'timestamp'>) => Promise<void>;
  log: (issueKey: string | null, step: string, outcome: string) => Promise<void>;
  now: () => Date;
}

export function nightlyBranch(date: Date): string {
  return `night/${date.toISOString().slice(0, 10)}`;
}

export function initialNightlyState(branch: string): NightlyState {
  return { branch, prNumber: null, prUrl: null, acceptedFixes: 0, publishedAcceptedFixes: 0, acceptedIssueKeys: [], budgetStopReason: null, baseBranchSha: null, baseBranchMovement: null };
}

export function defaultNightlyDependencies(config: Config, runId: string, options: { runsDir: string; now?: () => Date; repositoryDir?: string }): NightlyDependencies {
  const github = githubConfigFrom(config);
  const sonar = { sonarHost: config.sonarHost, sonarToken: config.sonarToken };
  const ledgerPath = path.join(options.runsDir, runId, 'ledger.jsonl');
  const now = options.now ?? (() => new Date());
  return {
    repositoryDir: options.repositoryDir ?? process.cwd(), localBranchExists, createBranch, branchExistsOnOrigin, remoteBranchSha,
    push: (branch, timeoutMs, cwd) => push(branch, timeoutMs, cwd, github),
    findPullRequest: (branch, timeout) => findPullRequest(branch, timeout, github),
    openPullRequest: (branch, title, body, timeout, base) => openPullRequest(branch, title, body, timeout, base, github),
    updatePullRequest: (number, title, body, timeout) => updatePullRequest(number, title, body, timeout, github),
    getQualityGate: (project, number, timeout) => getQualityGateDetails(project, number, timeout, sonar),
    record: async (entry) => appendJsonlLine(ledgerPath, { ...entry, timestamp: now().toISOString() }),
    log: async (issueKey, step, outcome) => logEvent(runId, issueKey, step, outcome, options.runsDir),
    now,
  };
}

export class Nightly {
  readonly branch: string;
  private state: NightlyState;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: Config,
    private readonly deps: NightlyDependencies,
    private readonly directory: string,
    saved?: NightlyState,
  ) {
    this.state = { ...initialNightlyState(saved?.branch ?? nightlyBranch(deps.now())), ...saved };
    this.state.acceptedIssueKeys ??= [];
    this.branch = this.state.branch;
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private async save(): Promise<void> {
    await writeJsonFile(path.join(this.directory, 'nightly.json'), this.state);
  }

  get snapshot(): Readonly<NightlyState> { return this.state; }

  private async observeBaseBranch(): Promise<void> {
    const sha = await this.deps.remoteBranchSha(this.config.baseBranch, 30_000, this.deps.repositoryDir);
    if (this.state.baseBranchSha === null) {
      this.state.baseBranchSha = sha;
      await this.deps.record({ kind: 'base_branch', outcome: 'baseline', branch: this.config.baseBranch, reason: `${this.config.baseBranch} started at ${sha}.` });
      await this.save();
      return;
    }
    if (this.state.baseBranchSha === sha) {
      await this.deps.record({ kind: 'base_branch', outcome: 'unchanged', branch: this.config.baseBranch, reason: `${this.config.baseBranch} remained at ${sha}; it did not move during the shift.` });
      return;
    }
    const movement = `Base branch ${this.config.baseBranch} moved during the shift: ${this.state.baseBranchSha} to ${sha}. No rebase or force-push was performed.`;
    if (this.state.baseBranchMovement === movement) return;
    this.state.baseBranchMovement = movement;
    await this.deps.record({ kind: 'base_branch', outcome: 'moved', branch: this.config.baseBranch, reason: movement });
    await this.deps.log(null, 'nightly', movement);
    await this.save();
  }

  prepare(): Promise<void> {
    return this.serialized(async () => {
      await this.observeBaseBranch();
      const existing = await this.deps.findPullRequest(this.branch, 30_000);
      if (isClosed(existing)) {
        await this.stop('The nightly pull request is already closed or merged. No new jobs will start.');
        return;
      }
      if (existing !== null) {
        this.state.prNumber = String(existing.number);
        this.state.prUrl = existing.html_url ?? `https://github.com/${this.config.githubOwner}/${this.config.githubRepo}/pull/${existing.number}`;
      }
      await this.save();
      await this.deps.record({ kind: 'effect', outcome: 'intent', reason: `nightly-branch:${this.branch}` });
      if (!await this.deps.branchExistsOnOrigin(this.branch, 30_000, this.deps.repositoryDir)) {
        if (!await this.deps.localBranchExists(this.branch, 30_000, this.deps.repositoryDir)) {
          await this.deps.createBranch(this.branch, this.config.baseBranch, 30_000, this.deps.repositoryDir);
        }
        await this.deps.push(this.branch, 60_000, this.deps.repositoryDir);
      }
      await this.deps.record({ kind: 'effect', outcome: 'done', reason: `nightly-branch:${this.branch}` });
      await this.deps.log(null, 'nightly', `Using ${this.branch}; ${this.config.baseBranch} requires human sign-off.`);
    });
  }

  budget(): Promise<boolean> {
    return this.serialized(async () => {
      if (this.state.budgetStopReason !== null) return false;
      if (this.state.prNumber === null) {
        await this.deps.record({ kind: 'quality_budget', outcome: 'not_ready', reason: 'Nightly pull request has not been opened; no nightly gate is available before the first fix.' });
        return true;
      }
      const gate = await this.deps.getQualityGate(this.config.sonarProjectKey, this.state.prNumber, 30_000);
      await this.deps.record({ kind: 'gate', outcome: gate.status, location: 'nightly', reason: JSON.stringify(gate.conditions) });
      const failing = gate.conditions.filter((condition) => condition.status !== 'OK');
      if (gate.status === 'OK' && failing.length === 0) return true;
      const detail = failing.map((condition) => `${condition.metricKey ?? 'unnamed condition'}=${condition.status}`).join(', ');
      await this.stop(`Nightly quality budget failed: gate ${gate.status}${detail === '' ? '' : `; ${detail}`}. No new jobs will start.`);
      return false;
    });
  }

  private async stop(reason: string): Promise<void> {
    if (this.state.budgetStopReason === null) {
      this.state.budgetStopReason = reason;
      await this.deps.record({ kind: 'quality_budget', outcome: 'stopped', reason });
      await this.deps.log(null, 'quality_budget', reason);
    }
    await this.save();
  }

  accepted(issueKey: string): Promise<void> {
    return this.serialized(async () => {
      if (this.state.acceptedIssueKeys.includes(issueKey)) return;
      this.state.acceptedIssueKeys.push(issueKey);
      this.state.acceptedFixes = this.state.acceptedIssueKeys.length;
      await this.save();
      if (this.state.acceptedFixes - this.state.publishedAcceptedFixes >= 3) await this.publishNow();
    });
  }

  restoreAccepted(entries: readonly LedgerEntry[]): Promise<void> {
    return this.serialized(async () => {
      const merged = entries.filter((entry) => entry.kind === 'job' && entry.outcome === 'merged' && entry.issueKey !== undefined).map((entry) => entry.issueKey as string);
      const accepted = [...new Set([...this.state.acceptedIssueKeys, ...merged])];
      if (accepted.length === this.state.acceptedIssueKeys.length) return;
      this.state.acceptedIssueKeys = accepted;
      this.state.acceptedFixes = accepted.length;
      await this.save();
    });
  }

  publish(): Promise<void> {
    return this.serialized(() => this.publishNow());
  }

  private async publishNow(): Promise<void> {
    if (this.state.acceptedFixes === 0 && this.state.prNumber === null) {
      await this.deps.log(null, 'nightly', 'No accepted fixes; no empty nightly pull request was opened.');
      return;
    }
    await this.observeBaseBranch();
    let existing = await this.deps.findPullRequest(this.branch, 30_000);
    if (isClosed(existing)) {
      await this.stop('The nightly pull request is closed or merged; a person must create the next nightly shift.');
      return;
    }
    if (existing !== null) {
      this.state.prNumber = String(existing.number);
      this.state.prUrl = existing.html_url ?? `https://github.com/${this.config.githubOwner}/${this.config.githubRepo}/pull/${existing.number}`;
    }
    await this.deps.record({ kind: 'effect', outcome: 'intent', reason: `nightly-pull-request:${this.branch}` });
    if (existing !== null && this.state.prNumber !== null) {
      if (existing.body !== nightlyBody(this.state, this.config.baseBranch)) await this.deps.updatePullRequest(this.state.prNumber, nightlyTitle(this.branch), nightlyBody(this.state, this.config.baseBranch), 30_000);
    } else {
      const number = await this.deps.openPullRequest(this.branch, nightlyTitle(this.branch), nightlyBody(this.state, this.config.baseBranch), 30_000, this.config.baseBranch);
      this.state.prNumber = number;
      this.state.prUrl = `https://github.com/${this.config.githubOwner}/${this.config.githubRepo}/pull/${number}`;
    }
    await this.save();
    await this.deps.record({ kind: 'effect', outcome: 'done', reason: `nightly-pull-request:${this.branch}` });
    this.state.publishedAcceptedFixes = this.state.acceptedFixes;
    await this.save();
    await this.deps.record({ kind: 'nightly', outcome: 'published', prNumber: this.state.prNumber ?? undefined, prUrl: this.state.prUrl ?? undefined, branch: this.branch, reason: `Human sign-off required before merge to ${this.config.baseBranch}.` });
    await this.deps.log(null, 'nightly', `PR #${this.state.prNumber ?? 'unknown'} awaits human sign-off.`);
  }
}

function isClosed(pr: PullRequest | null): boolean {
  return pr?.merged_at != null || pr?.state === 'closed';
}

function nightlyTitle(branch: string): string {
  return `Night shift ${branch.slice(6)}: human sign-off required`;
}

export function nightlyBody(state: NightlyState, baseBranch: string): string {
  return [
    '## Human sign-off required',
    `This is the only pull request from the nightly branch to ${baseBranch}. The crew must not merge it.`,
    `- Branch: ${state.branch}`,
    `- Base branch: ${baseBranch}`,
    state.baseBranchMovement ?? `- Base branch movement: none observed from ${state.baseBranchSha ?? 'an unrecorded starting SHA'}.`,
    `- Accepted fixes: ${state.acceptedFixes}`,
    `- Accepted issues: ${state.acceptedIssueKeys.join(', ') || 'None'}`,
    '- Each included fix passed tests, diff limits, its SonarQube gate and independent review.',
    state.budgetStopReason === null ? '- Quality budget: no stop recorded.' : `- Quality budget: ${state.budgetStopReason}`,
  ].join('\n');
}

export async function readNightlyState(directory: string): Promise<NightlyState | undefined> {
  try { return await readJsonFile<NightlyState>(path.join(directory, 'nightly.json')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

