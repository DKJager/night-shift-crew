// Git operations using execFile with argument arrays
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolve } from 'node:path';
import { sharedGitHubTokenProvider } from './github-auth.js';
import type { GitHubConfig } from './github.js';

const execFileAsync = promisify(execFile);

// For testing - allow injection of execFile implementation
let execFileImpl = execFileAsync;

export function setExecFileImplementation(impl: typeof execFileAsync): void {
  execFileImpl = impl;
}

export async function withExecFileImplementation<T>(impl: typeof execFileAsync, run: () => Promise<T>): Promise<T> {
  const previous = execFileImpl;
  execFileImpl = impl;
  try { return await run(); } finally { execFileImpl = previous; }
}

export async function localBranchExists(branchName: string, timeoutMs: number = 10000, cwd?: string): Promise<boolean> {
  try {
    await execFileImpl('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 1 || code === '1') return false;
    throw new Error(`Failed to check local branch: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createBranch(branchName: string, baseBranch: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['branch', branchName, baseBranch], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to create branch: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function addWorktree(branchName: string, path: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'add', path, branchName], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to add worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createWorktree(branchName: string, directory: string, baseBranch: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'add', '-b', branchName, directory, baseBranch], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to create worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function removeWorktree(path: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'remove', '--force', path], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to remove worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function stageAll(timeoutMs: number = 10000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['add', '-A'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to stage changes: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function worktreeExists(path: string, timeoutMs: number = 10000, cwd?: string): Promise<boolean> {
  try {
    const { stdout } = await execFileImpl('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return resolve(stdout.trim()) === resolve(path);
  } catch {
    return false;
  }
}

export async function pruneWorktrees(timeoutMs: number = 30000, cwd?: string): Promise<void> {
  await execFileImpl('git', ['worktree', 'prune'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
}

export interface DiffStats {
  files: number;
  lines: number;
  binaryFiles?: string[];
}

export function readNumstat(stdout: string): DiffStats {
  const rows = stdout.split('\n').filter((line) => line.trim() !== '');
  const binaryFiles: string[] = [];
  const lines = rows.reduce((total, row) => {
    const [added, removed, ...path] = row.split('\t');
    if (added === '-' || removed === '-') {
      binaryFiles.push(path.join('\t'));
      return total;
    }
    return total + Number(added) + Number(removed);
  }, 0);
  return { files: rows.length, lines, ...(binaryFiles.length === 0 ? {} : { binaryFiles }) };
}

export async function getDiffStats(timeoutMs: number = 10000, cwd?: string): Promise<DiffStats> {
  try {
    await stageAll(timeoutMs, cwd);
    const { stdout } = await execFileImpl('git', ['diff', '--cached', '--numstat'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return readNumstat(stdout);
  } catch (error) {
    throw new Error(`Failed to get diff stats: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getDiff(timeoutMs: number = 10000, cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileImpl('git', ['diff', '--cached', '--no-ext-diff', '--no-color'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return stdout;
  } catch (error) {
    throw new Error(`Failed to read diff: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getCommitSha(timeoutMs: number = 10000, cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileImpl('git', ['rev-parse', 'HEAD'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return stdout.trim();
  } catch (error) {
    throw new Error(`Failed to read commit SHA: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function branchExistsOnOrigin(branchName: string, timeoutMs: number = 10000, cwd?: string): Promise<boolean> {
  try {
    const { stdout } = await execFileImpl('git', ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branchName}`], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return stdout.trim().length > 0;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 2 || code === '2') return false;
    throw new Error(`Failed to check remote branch: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function remoteBranchSha(branchName: string, timeoutMs: number = 10000, cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileImpl('git', ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branchName}`], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    const sha = stdout.trim().split(/\s+/, 1)[0] ?? '';
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`Remote branch has no commit SHA: ${branchName}`);
    return sha;
  } catch (error) {
    throw new Error(`Failed to read remote branch SHA: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function commit(message: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    // Set git user identity if environment variables are provided
    const gitName = process.env.NIGHT_SHIFT_GIT_NAME ?? 'Night Shift Crew';
    const gitEmail = process.env.NIGHT_SHIFT_GIT_EMAIL ?? 'night-shift-crew@users.noreply.github.com';
    
    await execFileImpl('git', ['-c', `user.name=${gitName}`, '-c', `user.email=${gitEmail}`, 'add', '-A'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    await execFileImpl('git', ['-c', `user.name=${gitName}`, '-c', `user.email=${gitEmail}`, 'commit', '-m', message], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to commit: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function redactError(error: unknown, token: string | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  const withoutUrls = message.replace(/https:\/\/[^/@\s]+@/g, 'https://[redacted]@');
  return token === undefined ? withoutUrls : withoutUrls.split(token).join('[redacted]');
}

function gitCredentialEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}

async function authenticatedRemote(config: GitHubConfig, timeoutMs: number, cwd?: string): Promise<{ arguments: string[]; token?: string }> {
  let token: string | undefined;
  try {
    const { stdout } = await execFileImpl('git', ['remote', 'get-url', 'origin'], {
      timeout: timeoutMs,
      ...(cwd === undefined ? {} : { cwd }),
    });
    const remote = stdout.trim();
    if (!remote.startsWith('https://')) return { arguments: ['origin'] };
    const url = new URL(remote);
    if (url.username !== '' || url.password !== '') throw new Error('The origin HTTPS URL must not contain credentials.');
    const auth = sharedGitHubTokenProvider(config);
    token = await auth.token();
    if (token.includes('\r') || token.includes('\n')) throw new Error('GitHub returned an invalid token.');
    url.username = auth.appAuthentication ? 'x-access-token' : 'oauth2';
    url.password = token;
    // URL encodes token bytes when constructing its serialized form; git decodes
    // userinfo before authenticating. This URL is never stored in repository config.
    return { arguments: [url.toString()], token };
  } catch (error) {
    throw new Error(`Failed to prepare authenticated push: ${redactError(error, token)}`);
  }
}

export async function fetchNightlyBranch(branchName: string, timeoutMs: number = 60000, cwd?: string, config?: import('./github.js').GitHubConfig): Promise<void> {
  const remote = config === undefined
    ? { arguments: ['origin'], token: undefined }
    : await authenticatedRemote(config, timeoutMs, cwd);
  const refspec = `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`;
  try {
    await execFileImpl('git', ['fetch', remote.arguments[0] as string, refspec], {
      timeout: timeoutMs,
      ...(cwd === undefined ? {} : { cwd }),
      ...(remote.token === undefined ? {} : { env: gitCredentialEnvironment() }),
    });
  } catch (error) {
    throw new Error(`Failed to fetch nightly branch: ${redactError(error, remote.token)}`);
  }
}

export async function push(branchName: string, timeoutMs: number = 60000, cwd?: string, config?: import('./github.js').GitHubConfig): Promise<void> {
  const remote = config === undefined
    ? { arguments: ['origin'], token: undefined }
    : await authenticatedRemote(config, timeoutMs, cwd);
  try {
    await execFileImpl('git', ['push', '-u', remote.arguments[0] as string, branchName], {
      timeout: timeoutMs,
      ...(cwd === undefined ? {} : { cwd }),
      ...(remote.token === undefined ? {} : { env: gitCredentialEnvironment() }),
    });
  } catch (error) {
    throw new Error(`Failed to push: ${redactError(error, remote.token)}`);
  }
}