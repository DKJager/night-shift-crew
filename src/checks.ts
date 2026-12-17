// Check operations
// Runs target test command, enforces max files/lines, refuses changes to tests/lockfiles/CI/config
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';

const execFileAsync = promisify(execFile);

// For testing - allow injection of implementations
let execFileImpl = execFileAsync;
let readdirImpl = readdir;
let readFileImpl = readFile;

export function setImplementations(impls: {
  execFile?: typeof execFileAsync;
  readdir?: typeof readdir;
  readFile?: typeof readFile;
}): void {
  if (impls.execFile) execFileImpl = impls.execFile;
  if (impls.readdir) readdirImpl = impls.readdir;
  if (impls.readFile) readFileImpl = impls.readFile;
}

export async function runTests(timeoutMs: number = 300000, cwd?: string): Promise<boolean> {
  try {
    // Try npm test first
    await execFileImpl('npm', ['test'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    return true;
  } catch (error) {
    console.error(`Test execution failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export async function checkDiffLimits(
  maxFiles: number,
  maxLines: number,
  timeoutMs: number = 10000,
  cwd?: string
): Promise<{ withinLimits: boolean; files: number; lines: number }> {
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
    
    return {
      withinLimits: files <= maxFiles && lines <= maxLines,
      files,
      lines
    };
  } catch (error) {
    throw new Error(`Failed to check diff limits: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function checkChangedFiles(timeoutMs: number = 10000, cwd?: string): Promise<boolean> {
  try {
    // Get list of changed files
    const { stdout } = await execFileImpl('git', ['diff', '--name-only'], { timeout: timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
    const files = stdout.split('\n').filter(Boolean);
    
    // Check for forbidden file types
    for (const file of files) {
      // Refuse changes to tests
      if (file.includes('.test.') || file.includes('.spec.') || file.startsWith('test/')) {
        throw new Error(`Changes to test files are not allowed: ${file}`);
      }
      
      // Refuse changes to lockfiles
      if (file.endsWith('package-lock.json') || file.endsWith('yarn.lock') || file.endsWith('pnpm-lock.yaml')) {
        throw new Error(`Changes to lockfiles are not allowed: ${file}`);
      }
      
      // Refuse changes to CI config
      if (file.startsWith('.github/') || file.startsWith('.gitlab/') || file.startsWith('.circleci/')) {
        throw new Error(`Changes to CI configuration are not allowed: ${file}`);
      }
      
      // Refuse changes to config files
      if (file.startsWith('config/') || file.endsWith('.config.js') || file.endsWith('.config.ts')) {
        throw new Error(`Changes to configuration files are not allowed: ${file}`);
      }
    }
    
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Changes to')) {
      throw error; // Re-throw specific file change errors
    }
    throw new Error(`Failed to check changed files: ${error instanceof Error ? error.message : String(error)}`);
  }
}