// GitHub operations through the REST API
import { loadConfig } from './config.js';
import { sharedGitHubTokenProvider } from './github-auth.js';

export type GitHubConfig = Pick<
  import('./config.js').Config,
  'githubOwner' | 'githubRepo' | 'githubToken' | 'githubAppId' | 'githubAppInstallationId' | 'githubAppKeyFile' | 'githubApiUrl'
>;

export interface PullRequest {
  number: number;
  title: string;
  state: string;
  merged_at: string | null;
  head: { ref: string };
  base?: { ref: string };
  html_url?: string | null;
  body?: string | null;
  updated_at?: string | null;
}

export type PullRequestState = 'open' | 'merged' | 'closed';

export class GitHubApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

export function githubConfigFrom(config: import('./config.js').Config): GitHubConfig {
  return {
    githubOwner: config.githubOwner,
    githubRepo: config.githubRepo,
    githubToken: config.githubToken,
    githubAppId: config.githubAppId,
    githubAppInstallationId: config.githubAppInstallationId,
    githubAppKeyFile: config.githubAppKeyFile,
    githubApiUrl: config.githubApiUrl,
  };
}

// For testing - allow injection of fetch implementation
let fetchImpl: typeof fetch = globalThis.fetch;

export function setFetchImplementation(fetch: typeof globalThis.fetch): void {
  fetchImpl = fetch;
}

const GITHUB_API_BASE = 'https://api.github.com';

function githubApiBase(supplied?: GitHubConfig): string {
  return supplied?.githubApiUrl ?? process.env.GITHUB_API_URL ?? GITHUB_API_BASE;
}

async function authorization(config: GitHubConfig): Promise<string> {
  return `Bearer ${await sharedGitHubTokenProvider(config).token()}`;
}

function redactToken(message: string, token: string): string {
  return message.split(token).join('[redacted]').replace(/https:\/\/[^/@\s]+@/g, 'https://[redacted]@');
}

async function errorMessage(error: unknown, config: GitHubConfig): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  try { return redactToken(message, await sharedGitHubTokenProvider(config).token()); }
  catch { return message.replace(/https:\/\/[^/@\s]+@/g, 'https://[redacted]@'); }
}

export type GitHubFailureResponse = Pick<Response, 'status' | 'statusText'> & { json: () => Promise<unknown> };

export async function githubFailure(response: GitHubFailureResponse): Promise<GitHubApiError> {
  const status = `${response.status} ${response.statusText}`.trim();
  let body = '';
  try {
    const value: unknown = await response.json();
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const message = typeof record.message === 'string' ? record.message : '';
      const errors = Array.isArray(record.errors) ? record.errors.map((error) => JSON.stringify(error)).join('; ') : '';
      body = [message, errors].filter((detail) => detail !== '').join('; errors: ');
    } else if (value !== undefined) body = String(value);
  } catch { body = 'GitHub returned a non-JSON error response.'; }
  return new GitHubApiError(response.status, `GitHub API error: ${status}${body === '' ? '' : `: ${body}`}`);
}

export async function githubFailureMessage(response: GitHubFailureResponse): Promise<string> {
  return (await githubFailure(response)).message;
}

async function githubRequest(url: string, method: string, timeoutMs: number, supplied: GitHubConfig, body?: object): Promise<Response> {
  return fetchImpl(url, {
    method,
    headers: {
      Authorization: await authorization(supplied),
      Accept: 'application/vnd.github.v3+json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      'User-Agent': 'Night-Shift-Crew',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function findPullRequestWithBase(
  branchName: string,
  timeoutMs: number,
  supplied: GitHubConfig,
  baseBranch?: string,
): Promise<PullRequest | null> {
  const { githubOwner, githubRepo } = supplied;
  const base = baseBranch === undefined ? '' : `&base=${encodeURIComponent(baseBranch)}`;
  const url = `${githubApiBase(supplied)}/repos/${githubOwner}/${githubRepo}/pulls?state=all&head=${githubOwner}:${encodeURIComponent(branchName)}${base}`;
  const response = await githubRequest(url, 'GET', timeoutMs, supplied);
  if (!response.ok) throw new Error(await githubFailureMessage(response));
  const pullRequests: unknown = await response.json();
  if (!Array.isArray(pullRequests)) throw new Error('GitHub pull request response was not an array.');
  const candidates = pullRequests.filter((value): value is PullRequest => typeof value === 'object' && value !== null);
  const matching = baseBranch === undefined ? candidates : candidates.filter((pr) => (pr.base?.ref ?? baseBranch) === baseBranch);
  return matching[0] ?? null;
}

export async function findPullRequest(branchName: string, timeoutMs: number = 30000, supplied?: GitHubConfig): Promise<PullRequest | null> {
  const config = supplied ?? loadConfig();
  try {
    return await findPullRequestWithBase(branchName, timeoutMs, config);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    }
    throw new Error(`Failed to find pull request: ${await errorMessage(error, config)}`);
  }
}

export const NOTHING_TO_PUBLISH = 'nothing to publish';

export class NothingToPublishError extends Error {
  constructor(head: string, base: string) {
    super(`${NOTHING_TO_PUBLISH}: ${head} has no commits ahead of ${base}.`);
    this.name = 'NothingToPublishError';
  }
}

export function isNothingToPublish(error: unknown): boolean {
  return error instanceof NothingToPublishError
    || (error instanceof Error && error.message.toLowerCase().includes(NOTHING_TO_PUBLISH));
}

export async function branchHasCommitsAhead(
  branchName: string,
  baseBranch: string,
  timeoutMs: number = 30000,
  supplied?: GitHubConfig,
): Promise<boolean> {
  const config = supplied ?? loadConfig();
  try {
    const url = `${githubApiBase(supplied)}/repos/${config.githubOwner}/${config.githubRepo}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branchName)}`;
    const response = await githubRequest(url, 'GET', timeoutMs, config);
    if (!response.ok) throw new Error(await githubFailureMessage(response));
    const comparison: unknown = await response.json();
    if (typeof comparison !== 'object' || comparison === null || !('status' in comparison) || typeof comparison.status !== 'string') {
      throw new Error('GitHub comparison response has no status.');
    }
    if (['identical', 'behind'].includes(comparison.status)) return false;
    if (!['ahead', 'diverged'].includes(comparison.status)) throw new Error(`Unknown GitHub comparison status: ${comparison.status}`);
    if (!('ahead_by' in comparison) || typeof comparison.ahead_by !== 'number' || !Number.isSafeInteger(comparison.ahead_by) || comparison.ahead_by < 0) {
      throw new Error('GitHub comparison response has no valid ahead_by count.');
    }
    return comparison.ahead_by > 0;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to compare pull request branches: ${await errorMessage(error, config)}`);
  }
}

export async function openPullRequest(
  branchName: string,
  title: string,
  body: string,
  timeoutMs: number = 30000,
  baseBranch: string,
  supplied?: GitHubConfig
): Promise<string> {
  const config = supplied ?? loadConfig();
  const { githubOwner, githubRepo } = config;
  try {
    const url = `${githubApiBase(supplied)}/repos/${githubOwner}/${githubRepo}/pulls`;
    const response = await githubRequest(url, 'POST', timeoutMs, config, { title, body, head: branchName, base: baseBranch });
    if (response.status === 422) {
      const existing = await findPullRequestWithBase(branchName, timeoutMs, config, baseBranch);
      if (existing !== null) return String(existing.number);
      if (!await branchHasCommitsAhead(branchName, baseBranch, timeoutMs, config)) throw new NothingToPublishError(branchName, baseBranch);
      throw new Error(await githubFailureMessage(response));
    }
    if (!response.ok) throw new Error(await githubFailureMessage(response));
    const pr: PullRequest = await response.json();
    return String(pr.number);
  } catch (error) {
    if (error instanceof NothingToPublishError) throw error;
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to open pull request: ${await errorMessage(error, config)}`);
  }
}

export async function listCrewPullRequests(timeoutMs: number = 30000, supplied?: GitHubConfig): Promise<PullRequest[]> {
  const config = supplied ?? loadConfig();
  const pullRequests: PullRequest[] = [];
  try {
    for (let page = 1; page <= 100; page += 1) {
      const url = `${githubApiBase(supplied)}/repos/${config.githubOwner}/${config.githubRepo}/pulls?state=all&per_page=100&page=${page}`;
      const response = await githubRequest(url, 'GET', timeoutMs, config);
      if (!response.ok) throw new Error(await githubFailureMessage(response));
      const values: unknown = await response.json();
      if (!Array.isArray(values)) throw new Error('GitHub pull request response was not an array.');
      for (const value of values) if (typeof value === 'object' && value !== null) pullRequests.push(value as PullRequest);
      if (values.length < 100) return pullRequests;
    }
    throw new Error('GitHub pull request listing exceeded the 10,000-result API limit.');
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to list crew pull requests: ${await errorMessage(error, config)}`);
  }
}

export function crewIssueKeysWithPullRequests(pullRequests: readonly PullRequest[]): Set<string> {
  const keys = new Set<string>();
  for (const pr of pullRequests) {
    if (pr.merged_at == null && pr.state !== 'open') continue;
    if (typeof pr.head?.ref !== 'string' || !pr.head.ref.startsWith('crew/') || pr.head.ref.length === 5) continue;
    keys.add(pr.head.ref.slice(5));
  }
  return keys;
}

export async function mergePullRequest(prNumber: string, timeoutMs: number = 60000, supplied?: GitHubConfig): Promise<void> {
  const config = supplied ?? loadConfig();
  const { githubOwner, githubRepo } = config;
  try {
    const url = `${githubApiBase(supplied)}/repos/${githubOwner}/${githubRepo}/pulls/${prNumber}/merge`;
    
    const response = await githubRequest(url, 'PUT', timeoutMs, config, { merge_method: 'squash' });
    
    if (!response.ok) throw new Error(await githubFailureMessage(response));
    const result: { merged?: boolean; message?: string } = await response.json();
    if (result.merged !== true) throw new Error(`GitHub did not merge pull request: ${result.message ?? 'unknown response'}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to merge pull request: ${await errorMessage(error, config)}`);
  }
}

export async function updatePullRequest(
  prNumber: string,
  title: string,
  body: string,
  timeoutMs: number = 30000,
  supplied?: GitHubConfig,
): Promise<void> {
  const config = supplied ?? loadConfig();
  const { githubOwner, githubRepo } = config;
  try {
    const response = await githubRequest(
      `${githubApiBase(supplied)}/repos/${githubOwner}/${githubRepo}/pulls/${prNumber}`,
      'PATCH', timeoutMs, config, { title, body },
    );
    if (!response.ok) throw new Error(await githubFailureMessage(response));
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to update pull request: ${await errorMessage(error, config)}`);
  }
}
