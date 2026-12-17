// Git operations using execFile with argument arrays
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// For testing - allow injection of execFile implementation
let execFileImpl = execFileAsync;

export function setExecFileImplementation(impl: typeof execFileAsync): void {
  execFileImpl = impl;
}

export async function addWorktree(branchName: string, path: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'add', path, branchName], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to add worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function createWorktree(branchName: string, directory: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'add', '-b', branchName, directory], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to create worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function removeWorktree(path: string, timeoutMs: number = 30000): Promise<void> {
  try {
    await execFileImpl('git', ['worktree', 'remove', path], { timeout: timeoutMs });
  } catch (error) {
    throw new Error(`Failed to remove worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getDiffStats(timeoutMs: number = 10000, cwd?: string): Promise<{ files: number; lines: number }> {
  try {
    const { stdout } = await execFileImpl('git', ['diff', '--stat'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    
    // Parse the diff stat output
    const filesMatch = stdout.match(/(\d+) files? changed/);
    const insertionsMatch = stdout.match(/(\d+) insertion/);
    const deletionsMatch = stdout.match(/(\d+) deletion/);
    
    const files = filesMatch ? parseInt(filesMatch[1], 10) : 0;
    const insertions = insertionsMatch ? parseInt(insertionsMatch[1], 10) : 0;
    const deletions = deletionsMatch ? parseInt(deletionsMatch[1], 10) : 0;
    const lines = insertions + deletions;
    
    return { files, lines };
  } catch (error) {
    throw new Error(`Failed to get diff stats: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getDiff(timeoutMs: number = 10000, cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileImpl('git', ['diff', '--no-ext-diff', '--no-color'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return stdout;
  } catch (error) {
    throw new Error(`Failed to read diff: ${error instanceof Error ? error.message : String(error)}`);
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

export async function commit(message: string, timeoutMs: number = 30000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['add', '.'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    await execFileImpl('git', ['commit', '-m', message], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to commit: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function push(branchName: string, timeoutMs: number = 60000, cwd?: string): Promise<void> {
  try {
    await execFileImpl('git', ['push', '-u', 'origin', branchName], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  } catch (error) {
    throw new Error(`Failed to push: ${error instanceof Error ? error.message : String(error)}`);
  }
}