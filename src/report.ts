import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { getRunDir, readJsonlFile } from './store.js';

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

/** The only input to reporting: facts already recorded by the crew. */
export interface LedgerEntry {
  timestamp: string;
  kind: 'shift' | 'job' | 'crash' | 'resume' | 'gate' | 'review' | 'tokens' | 'nightly' | 'quality_budget' | 'base_branch' | 'effect';
  outcome: string;
  issueKey?: string;
  reason?: string;
  location?: string;
  fixer?: string;
  reviewer?: string;
  tokens?: TokenUsage;
  prNumber?: string;
  prUrl?: string;
  branch?: string;
}

export interface MorningReportData {
  shiftTimes: string;
  hoursWorked: string;
  crashes: Array<{ time: string; location: string }>;
  jobs: { tried: number; merged: number; open: number; dropped: number };
  settlements: Array<{ issue: string; outcome: string; reason: string }>;
  issuesClosed: number;
  qualityGateStatus: string;
  tokensUsed: string;
  disagreements: Array<{ fixer: string; reviewer: string; issue: string }>;
  needsYou: Array<{ issue: string; reason: string }>;
  nightlyPullRequest: { branch: string; number: string; url: string } | null;
  qualityBudget: string;
  baseBranchStatus: string;
}

const eventKeys: Record<LedgerEntry['kind'], ReadonlySet<string>> = {
  shift: new Set(['timestamp', 'kind', 'outcome', 'reason']),
  job: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'reason']),
  crash: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'reason', 'location']),
  resume: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'reason', 'location']),
  gate: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'location', 'reason']),
  review: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'reason', 'fixer', 'reviewer']),
  tokens: new Set(['timestamp', 'kind', 'outcome', 'issueKey', 'tokens']),
  nightly: new Set(['timestamp', 'kind', 'outcome', 'reason', 'prNumber', 'prUrl', 'branch']),
  quality_budget: new Set(['timestamp', 'kind', 'outcome', 'reason']),
  base_branch: new Set(['timestamp', 'kind', 'outcome', 'reason', 'branch']),
  effect: new Set(['timestamp', 'kind', 'outcome', 'reason']),
};

const optionalText = ['issueKey', 'reason', 'location', 'fixer', 'reviewer', 'prNumber', 'prUrl', 'branch'] as const;
const tokenKeys = ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
}

function validateTokens(value: unknown): TokenUsage {
  if (!isRecord(value)) throw new Error('Ledger tokens must be an object.');
  const result: TokenUsage = {};
  for (const key of Object.keys(value)) {
    if (!(tokenKeys as readonly string[]).includes(key)) throw new Error(`Ledger contains an unsupported numeric field: tokens.${key}`);
  }
  for (const key of tokenKeys) {
    const count = value[key];
    if (count === undefined) continue;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Ledger tokens.${key} must be a non-negative integer.`);
    }
    result[key] = count;
  }
  if (tokenKeys.every((key) => result[key] === undefined)) throw new Error('Ledger token usage has no counts.');
  return result;
}

export function parseLedgerEntry(value: unknown): LedgerEntry {
  if (!isRecord(value) || typeof value.kind !== 'string' || !(value.kind in eventKeys)) {
    throw new Error('Ledger entry has an unknown kind or is not an object.');
  }
  const kind = value.kind as LedgerEntry['kind'];
  if (typeof value.timestamp !== 'string' || !isTimestamp(value.timestamp)) throw new Error('Ledger entry has an invalid timestamp.');
  if (typeof value.outcome !== 'string') throw new Error('Ledger entry has no outcome.');
  for (const key of Object.keys(value)) {
    if (!eventKeys[kind].has(key)) throw new Error(`Ledger ${kind} entry contains an unverified field: ${key}`);
  }
  for (const key of optionalText) {
    if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error(`Ledger ${key} must be text.`);
  }
  const result = { ...value, kind } as unknown as LedgerEntry;
  if (value.tokens !== undefined) result.tokens = validateTokens(value.tokens);
  if (kind === 'job' && !result.issueKey) throw new Error('Ledger job entry has no issue key.');
  if ((kind === 'crash' || kind === 'resume') && !result.location) throw new Error(`Ledger ${kind} entry has no resume location.`);
  if (kind === 'review' && (result.issueKey === undefined || result.fixer === undefined || result.reviewer === undefined)) {
    throw new Error('Ledger review entry must identify the issue, fixer and reviewer.');
  }
  if (kind === 'tokens' && result.tokens === undefined) throw new Error('Ledger token event has no token usage.');
  return result;
}

function latestSettlements(entries: readonly LedgerEntry[]): Map<string, LedgerEntry> {
  const settled = new Map<string, LedgerEntry>();
  for (const entry of entries) {
    if (entry.kind === 'job' && ['merged', 'left_open', 'dropped'].includes(entry.outcome)) settled.set(entry.issueKey ?? '', entry);
  }
  return settled;
}

function latestNightlyPr(entries: readonly LedgerEntry[]): MorningReportData['nightlyPullRequest'] {
  const entry = [...entries].reverse().find((item) => item.kind === 'nightly' && item.outcome === 'published');
  if (entry === undefined) return null;
  return { branch: entry.branch ?? 'Not recorded', number: entry.prNumber ?? 'Not recorded', url: entry.prUrl ?? 'Not recorded' };
}

function latestBudget(entries: readonly LedgerEntry[]): string {
  const entry = [...entries].reverse().find((item) => item.kind === 'quality_budget');
  return entry?.reason ?? 'No quality-budget observation recorded.';
}

function latestNightly(entries: readonly LedgerEntry[]): Array<{ issue: string; reason: string }> {
  const pr = latestNightlyPr(entries);
  if (pr === null) return [];
  const budget = [...entries].reverse().find((entry) => entry.kind === 'quality_budget' && entry.outcome === 'stopped');
  const moved = [...entries].reverse().find((entry) => entry.kind === 'base_branch' && entry.outcome === 'moved');
  return [{ issue: `Nightly PR #${pr.number}: ${pr.url}`, reason: `Human sign-off required before ${pr.branch} can merge to its configured base branch.${budget === undefined ? '' : ` ${budget.reason ?? ''}`}${moved === undefined ? '' : ` ${moved.reason ?? ''}`}` }];
}

function baseBranchStatus(entries: readonly LedgerEntry[]): string {
  const observations = entries.filter((entry) => entry.kind === 'base_branch');
  const moved = [...observations].reverse().find((entry) => entry.outcome === 'moved');
  if (moved !== undefined) return `MOVED: ${moved.reason ?? 'The configured base branch moved during the shift.'}`;
  return observations.at(-1)?.reason ?? 'No base-branch observation recorded.';
}

function elapsed(start: number, end: number): string {
  const minutes = Math.round((end - start) / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function tokenTotal(usage: TokenUsage): number {
  return usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
}

interface CrashResumption {
  time: string;
  crashLocation?: string;
  locations: string[];
  outcomes: string[];
}

function crashResumptions(entries: readonly LedgerEntry[]): MorningReportData['crashes'] {
  const incidents: CrashResumption[] = [];
  let current: CrashResumption | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === 'crash') {
      current = { time: entry.timestamp, crashLocation: entry.location ?? '', locations: [], outcomes: [] };
      incidents.push(current);
      continue;
    }
    if (entry.kind !== 'resume') continue;
    if (current === undefined) {
      if (entry.outcome !== 'started') continue;
      current = { time: entries[index - 1]?.timestamp ?? entry.timestamp, locations: [], outcomes: [] };
      incidents.push(current);
    }
    if (entry.location !== undefined && !current.locations.includes(entry.location)) current.locations.push(entry.location);
    if (['finished', 'failed'].includes(entry.outcome)) current.outcomes.push(entry.outcome);
  }
  return incidents.map(formatCrashResumption);
}

function formatCrashResumption(incident: CrashResumption): { time: string; location: string } {
  if (incident.crashLocation !== undefined) {
    const resumption = incident.locations.length === 0 ? 'no resume recorded' : `resumed at ${incident.locations.join(' and ')}`;
    return { time: incident.time, location: `${incident.crashLocation}; ${resumption}` };
  }
  const location = incident.locations.length === 0 ? 'location not recorded' : incident.locations.join(' and ');
  return { time: incident.time, location: `stopped abruptly (no crash entry was written); resumed at ${location}${resumeOutcome(incident)}` };
}

function resumeOutcome(incident: CrashResumption): string {
  if (incident.outcomes.includes('failed')) return '; resume failed';
  const complete = incident.outcomes.length === incident.locations.length && incident.outcomes.every((outcome) => outcome === 'finished');
  if (!complete || incident.outcomes.length === 0) return '';
  return incident.outcomes.length === 1 ? '; resume finished' : '; resumes finished';
}

export function ledgerReport(entries: readonly LedgerEntry[], now?: Date): MorningReportData {
  const started = entries.find((entry) => entry.kind === 'shift' && entry.outcome === 'started');
  if (started === undefined) throw new Error('Cannot report a shift without its ledger start time.');
  if (entries.some((entry) => entry.kind === 'job' && !['tried', 'merged', 'left_open', 'dropped', 'failed'].includes(entry.outcome))) {
    throw new Error('Ledger contains an unknown job outcome.');
  }
  const stopped = [...entries].reverse().find((entry) => entry.kind === 'shift' && entry.outcome === 'finished');
  const end = stopped?.timestamp ?? now?.toISOString();
  if (end === undefined || Date.parse(end) < Date.parse(started.timestamp)) {
    throw new Error('Cannot report an unfinished shift without a valid report time after its start.');
  }
  const settled = [...latestSettlements(entries).values()];
  const crashes = crashResumptions(entries);
  const counts = { merged: 0, open: 0, dropped: 0 };
  for (const entry of settled) {
    if (entry.outcome === 'merged') counts.merged += 1;
    if (entry.outcome === 'left_open') counts.open += 1;
    if (entry.outcome === 'dropped') counts.dropped += 1;
  }
  const disagreements = entries.filter((entry) => entry.kind === 'review' && entry.outcome === 'rejected').map((entry) => ({
    issue: entry.issueKey ?? '', fixer: entry.fixer ?? '', reviewer: entry.reviewer ?? entry.reason ?? '',
  }));
  const failures = entries.filter((entry) => entry.kind === 'job' && entry.outcome === 'failed').map((entry) => ({
    issue: entry.issueKey ?? 'unknown', reason: entry.reason ?? 'Job failed; no reason was recorded.',
  }));
  const needsYou = settled.filter((entry) => entry.outcome !== 'merged').map((entry) => ({
    issue: entry.issueKey ?? 'unknown', reason: entry.reason ?? 'No settlement reason was recorded.',
  }));
  needsYou.push(...failures.filter((failure) => !settled.some((entry) => entry.issueKey === failure.issue)));
  const tried = new Set(entries.filter((entry) => entry.kind === 'job').map((entry) => entry.issueKey));
  const settlements = settled.map((entry) => ({
    issue: entry.issueKey ?? 'unknown',
    outcome: entry.outcome,
    reason: entry.reason ?? 'No settlement reason was recorded.',
  }));
  const gates = entries.filter((entry) => entry.kind === 'gate' && entry.issueKey !== undefined);
  const latestGate = gates.at(-1);
  const tokens = entries.filter((entry) => entry.kind === 'tokens').reduce((sum, entry) => sum + tokenTotal(entry.tokens ?? {}), 0);
  return {
    shiftTimes: `${started.timestamp} – ${end}`,
    hoursWorked: elapsed(Date.parse(started.timestamp), Date.parse(end)),
    crashes,
    jobs: { tried: tried.size, merged: counts.merged, open: counts.open, dropped: counts.dropped },
    settlements,
    issuesClosed: counts.merged,
    qualityGateStatus: latestGate === undefined ? 'No quality gate observations in the ledger.' : `Latest: ${latestGate.issueKey ?? 'unknown issue'} — ${latestGate.outcome}`,
    tokensUsed: tokens === 0 && !entries.some((entry) => entry.kind === 'tokens') ? 'Not reported by providers.' : `${tokens}`,
    disagreements,
    needsYou: [...latestNightly(entries), ...needsYou],
    nightlyPullRequest: latestNightlyPr(entries),
    qualityBudget: latestBudget(entries),
    baseBranchStatus: baseBranchStatus(entries),
  };
}

export async function readMorningReport(runId: string, now?: Date): Promise<MorningReportData> {
  const entries = await readJsonlFile<unknown>(path.join(getRunDir(runId), 'ledger.jsonl'));
  return ledgerReport(entries.map(parseLedgerEntry), now);
}

function list(items: readonly string[]): string {
  return items.length === 0 ? '- None recorded.\n' : items.map((item) => `- ${item}\n`).join('');
}

function details(data: MorningReportData): Record<string, string> {
  return {
    needsYou: list(data.needsYou.map((entry) => `**${entry.issue}**: ${entry.reason}`)),
    nightly: `- Nightly pull request: ${data.nightlyPullRequest === null ? 'Not recorded.' : `${data.nightlyPullRequest.branch} #${data.nightlyPullRequest.number} ${data.nightlyPullRequest.url}`}\n- Human sign-off: required before merge to the configured base branch.\n- Base branch: ${data.baseBranchStatus}\n- Quality budget: ${data.qualityBudget}\n`,
    shift: `- ${data.shiftTimes}\n- Hours worked: ${data.hoursWorked}\n`,
    crashes: list(data.crashes.map((entry) => `${entry.time}: ${entry.location}`)),
    jobs: `- Tried: ${data.jobs.tried}\n- Merged: ${data.jobs.merged}\n- Left open: ${data.jobs.open}\n- Dropped: ${data.jobs.dropped}\n- Issues closed: ${data.issuesClosed}\n- Quality gate: ${data.qualityGateStatus}\n${list(data.settlements.map((entry) => `**${entry.issue}** ${entry.outcome}: ${entry.reason}`))}`,
    tokens: `- Model tokens: ${data.tokensUsed}\n`,
    disagreements: list(data.disagreements.map((entry) => `**${entry.issue}**: fixer ${entry.fixer}; reviewer: ${entry.reviewer}`)),
  };
}

export async function generateMarkdownReport(entries: readonly LedgerEntry[], now?: Date): Promise<string> {
  const data = ledgerReport(entries.map(parseLedgerEntry), now);
  const part = details(data);
  return `# Night Shift Crew morning report\n\n## Needs you\n\n${part.needsYou}\n## Nightly branch and human sign-off\n\n${part.nightly}\n## Shift\n\n${part.shift}\n## Crashes and resumption\n\n${part.crashes}\n## Work\n\n${part.jobs}\n${part.tokens}\n## Fixer and reviewer disagreements\n\n${part.disagreements}\nThe ledger has spoken. Optimism was not counted as a merge condition.\n`;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function htmlList(markdown: string): string {
  const items = markdown.trim().split('\n').map((line) => line.slice(2).replace(/\*\*(.*?)\*\*/g, '$1'));
  return `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

export async function generateHtmlReport(entries: readonly LedgerEntry[], now?: Date): Promise<string> {
  const data = ledgerReport(entries.map(parseLedgerEntry), now);
  const part = details(data);
  const sections = [
    ['Needs you', part.needsYou], ['Nightly branch and human sign-off', part.nightly], ['Shift', part.shift], ['Crashes and resumption', part.crashes],
    ['Work', part.jobs], ['Model usage', part.tokens], ['Fixer and reviewer disagreements', part.disagreements],
  ];
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night Shift Crew morning report</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#20242a}h1,h2{color:#243b53}section{margin:1.5rem 0}li{margin:.4rem 0}footer{border-top:1px solid #ccd3da;padding-top:1rem;color:#52606d}</style></head><body><h1>Night Shift Crew morning report</h1>${sections.map(([title, body]) => `<section><h2>${title}</h2>${htmlList(body ?? '')}</section>`).join('')}<footer>The ledger has spoken. Optimism was not counted as a merge condition.</footer></body></html>\n`;
}

export async function writeMorningReports(runId: string, now?: Date, runDirectory = getRunDir(runId)): Promise<{ markdownPath: string; htmlPath: string; data: MorningReportData }> {
  const entries = (await readJsonlFile<unknown>(path.join(runDirectory, 'ledger.jsonl'))).map(parseLedgerEntry);
  const data = ledgerReport(entries, now);
  const markdownPath = path.join(runDirectory, 'morning-report.md');
  const htmlPath = path.join(runDirectory, 'morning-report.html');
  const [markdown, html] = await Promise.all([generateMarkdownReport(entries, now), generateHtmlReport(entries, now)]);
  await Promise.all([writeFile(markdownPath, markdown, 'utf8'), writeFile(htmlPath, html, 'utf8')]);
  return { markdownPath, htmlPath, data };
}
