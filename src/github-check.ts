import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createGitHubTokenProvider } from './github-auth.js';
import type { GitHubConfig } from './github.js';

export interface RepositorySummary {
  fullName: string;
  defaultBranch: string;
  openPullRequestCount: number;
  expiresAt: string;
}

export interface GitHubCheckOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  readKeyFile?: (file: string) => Promise<string>;
  loadConfig?: () => GitHubConfig;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redact(message: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), message).replace(/https:\/\/[^/@\s]+@/g, 'https://[redacted]@');
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('GitHub repository response was not an object.');
  return value as Record<string, unknown>;
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`GitHub repository response has no ${name}.`);
  return value;
}

export function formatGitHubCheck(result: RepositorySummary): string {
  return [
    `Repository: ${result.fullName}`,
    `Default branch: ${result.defaultBranch}`,
    `Open pull requests: ${result.openPullRequestCount}`,
    `Token expires at: ${result.expiresAt}`,
  ].join('\n');
}

export async function runGitHubCheck(options: GitHubCheckOptions = {}): Promise<RepositorySummary> {
  const config = options.loadConfig?.() ?? loadConfig('github-check');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const provider = createGitHubTokenProvider(config, options);
  const token = await provider.token();
  // A personal access token has no expiry in GitHub's REST response; do not guess one.
  const expiresAt = provider.installationToken === undefined
    ? 'Not applicable (GITHUB_TOKEN).'
    : (await provider.installationToken()).expiresAt;
  try {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Night-Shift-Crew' };
    const repositoryResponse = await fetchImpl(`${config.githubApiUrl ?? 'https://api.github.com'}/repos/${config.githubOwner}/${config.githubRepo}`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!repositoryResponse.ok) throw new Error(`GitHub API error: ${repositoryResponse.status} ${repositoryResponse.statusText}`);
    const repository = record(await repositoryResponse.json());
    const pullsResponse = await fetchImpl(`${config.githubApiUrl ?? 'https://api.github.com'}/repos/${config.githubOwner}/${config.githubRepo}/pulls?state=open&per_page=100`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!pullsResponse.ok) throw new Error(`GitHub API error: ${pullsResponse.status} ${pullsResponse.statusText}`);
    const pulls: unknown = await pullsResponse.json();
    if (!Array.isArray(pulls)) throw new Error('GitHub pull request response was not an array.');
    return {
      fullName: required(repository.full_name, 'full_name'),
      defaultBranch: required(repository.default_branch, 'default_branch'),
      openPullRequestCount: pulls.length,
      expiresAt,
    };
  } catch (error) {
    throw new Error(`GitHub check failed: ${redact(errorText(error), [token, config.githubAppKeyFile ?? ''])}`);
  }
}

async function main(): Promise<void> {
  try { console.log(formatGitHubCheck(await runGitHubCheck())); }
  catch (error) {
    console.error('Error:', errorText(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
