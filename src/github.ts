// GitHub operations through the REST API
import { loadConfig } from './config.js';

export interface PullRequest {
  number: number;
  title: string;
  state: string;
  merged_at: string | null;
  head: { ref: string };
}

export type PullRequestState = 'open' | 'merged' | 'closed';

// For testing - allow injection of fetch implementation
let fetchImpl: typeof fetch = globalThis.fetch;

export function setFetchImplementation(fetch: typeof globalThis.fetch): void {
  fetchImpl = fetch;
}

const GITHUB_API_BASE = 'https://api.github.com';

export async function findPullRequest(branchName: string, timeoutMs: number = 30000): Promise<PullRequest | null> {
  const { githubOwner, githubRepo, githubToken } = loadConfig();
  try {
    const url = `${GITHUB_API_BASE}/repos/${githubOwner}/${githubRepo}/pulls?state=all&head=${githubOwner}:${branchName}`;
    
    const response = await fetchImpl(url, {
      headers: {
        'Authorization': `Bearer ${githubToken}`,
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'Night-Shift-Crew'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    
    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }
    
    const prs: PullRequest[] = await response.json();
    return prs[0] ?? null;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    }
    throw new Error(`Failed to find pull request: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function openPullRequest(
  branchName: string,
  title: string,
  body: string,
  timeoutMs: number = 30000
): Promise<string> {
  const { githubOwner, githubRepo, githubToken } = loadConfig();
  try {
    const url = `${GITHUB_API_BASE}/repos/${githubOwner}/${githubRepo}/pulls`;
    
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${githubToken}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Night-Shift-Crew'
      },
      body: JSON.stringify({
        title,
        body,
        head: branchName,
        base: 'main'
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    
    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }
    
    const pr: PullRequest = await response.json();
    return String(pr.number);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    }
    throw new Error(`Failed to open pull request: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function mergePullRequest(prNumber: string, timeoutMs: number = 60000): Promise<void> {
  const { githubOwner, githubRepo, githubToken } = loadConfig();
  try {
    const url = `${GITHUB_API_BASE}/repos/${githubOwner}/${githubRepo}/pulls/${prNumber}/merge`;
    
    const response = await fetchImpl(url, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${githubToken}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Night-Shift-Crew'
      },
      body: JSON.stringify({
        merge_method: 'squash'
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    
    if (!response.ok) throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    const result: { merged?: boolean; message?: string } = await response.json();
    if (result.merged !== true) throw new Error(`GitHub did not merge pull request: ${result.message ?? 'unknown response'}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`GitHub API timeout after ${timeoutMs}ms`);
    throw new Error(`Failed to merge pull request: ${error instanceof Error ? error.message : String(error)}`);
  }
}