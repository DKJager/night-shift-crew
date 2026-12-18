import { loadConfig, type Config } from './config.js';

export interface SonarIssue {
  key: string;
  component: string;
  project: string;
  rule: string;
  status: string;
  message: string;
  line: number;
  hash: string;
  creationDate: string;
  updateDate: string;
}

export type QualityGateStatus = 'OK' | 'ERROR' | 'NOT_READY';
export interface QualityGateCondition {
  metricKey: string | null;
  status: string;
  comparator: string | null;
  errorThreshold: string | null;
  actualValue: string | null;
}
export interface QualityGateDetails {
  status: QualityGateStatus;
  conditions: QualityGateCondition[];
  readAt: string;
}
export type SonarConfig = Pick<Config, 'sonarHost' | 'sonarToken'>;
const PAGE_SIZE = 500;
const API_RESULT_LIMIT = 10_000;
export const NOT_READY_GATE_TIMEOUT_MS = 30 * 60_000;
let fetchImpl: typeof fetch = globalThis.fetch;

export function setFetchImplementation(fetch: typeof globalThis.fetch): void {
  fetchImpl = fetch;
}

async function request(url: URL, token: string, timeoutMs: number): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token !== '') headers.Authorization = `Bearer ${token}`;
      const response = await fetchImpl(url.toString(), {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return await response.json();
      const error = new Error(`SonarQube API error: ${response.status} ${response.statusText}`);
      if (response.status < 500 || attempt === 1) throw error;
      lastError = error;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('SonarQube API error:') && !/^SonarQube API error: 5/.test(error.message)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

export async function searchIssues(projectKey: string, timeoutMs: number = 30_000): Promise<SonarIssue[]> {
  const { sonarHost, sonarToken } = loadConfig();
  const issues: SonarIssue[] = [];
  for (let offset = 0; offset < API_RESULT_LIMIT; offset += PAGE_SIZE) {
    const url = new URL('/api/issues/search', sonarHost);
    url.searchParams.set('componentKeys', projectKey);
    url.searchParams.set('statuses', 'OPEN,CONFIRMED');
    url.searchParams.set('ps', String(PAGE_SIZE));
    url.searchParams.set('p', String(Math.floor(offset / PAGE_SIZE) + 1));
    const data = record(await request(url, sonarToken, timeoutMs));
    const page = Array.isArray(data.issues) ? data.issues as SonarIssue[] : [];
    issues.push(...page.slice(0, API_RESULT_LIMIT - issues.length));
    if (page.length < PAGE_SIZE || issues.length >= API_RESULT_LIMIT) break;
  }
  return issues;
}

export async function getQualityGateDetails(projectKey: string, pullRequestId: string, timeoutMs: number = 30_000, supplied?: SonarConfig): Promise<QualityGateDetails> {
  const { sonarHost, sonarToken } = supplied ?? loadConfig();
  const url = new URL('/api/qualitygates/project_status', sonarHost);
  url.searchParams.set('projectKey', projectKey);
  url.searchParams.set('pullRequest', pullRequestId);
  try {
    const data = record(await request(url, sonarToken, timeoutMs));
    const projectStatus = record(data.projectStatus);
    const value = projectStatus.status;
    const status = value === 'OK' || value === 'ERROR' ? value : value === undefined || value === 'NONE' ? 'NOT_READY' : null;
    if (status === null) throw new Error(`Unknown SonarQube quality gate status: ${String(value)}`);
    const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions.map((condition) => {
      const item = record(condition);
      const optional = (field: string): string | null => typeof item[field] === 'string' ? item[field] : null;
      return { metricKey: optional('metricKey'), status: optional('status') ?? 'NOT_READY', comparator: optional('comparator'), errorThreshold: optional('errorThreshold'), actualValue: optional('actualValue') };
    }) : [];
    return { status, conditions, readAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('SonarQube API error: 404 ')) return { status: 'NOT_READY', conditions: [], readAt: new Date().toISOString() };
    throw error;
  }
}

export async function getQualityGateStatus(projectKey: string, pullRequestId: string, timeoutMs: number = 30_000): Promise<QualityGateStatus> {
  return (await getQualityGateDetails(projectKey, pullRequestId, timeoutMs)).status;
}
