import fs from 'fs/promises';
import path from 'path';

// Ensure the runs directory exists
async function ensureRunsDir(): Promise<void> {
  const runsDir = path.join(process.cwd(), 'runs');
  try {
    await fs.access(runsDir);
  } catch {
    await fs.mkdir(runsDir, { recursive: true });
  }
}

// Write data atomically to a JSON file
export async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  
  // Both the file contents and the directory entry must be durable before returning.
  const tempPath = `${filePath}.tmp`;
  const file = await fs.open(tempPath, 'w');
  try {
    await file.writeFile(JSON.stringify(data, null, 2), 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  await fs.rename(tempPath, filePath);
  const directory = await fs.open(dir, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

// Read data from a JSON file
export async function readJsonFile<T>(filePath: string): Promise<T> {
  const data = await fs.readFile(filePath, 'utf8');
  return JSON.parse(data) as T;
}

// Append a line to a JSONL file
export async function appendJsonlLine(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  
  const line = JSON.stringify(data) + '\n';
  const file = await fs.open(filePath, 'a');
  try {
    await file.writeFile(line, 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
}

// Read all lines from a JSONL file
export async function readJsonlFile<T>(filePath: string): Promise<T[]> {
  try {
    const data = await fs.readFile(filePath, 'utf8');
    return data
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as T);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

// Get the run directory path for a specific run ID
export function getRunDir(runId: string): string {
  return path.join(process.cwd(), 'runs', runId);
}

// Get the log file path for a specific run ID
export function getLogPath(runId: string, runsDirectory?: string): string {
  return path.join(runsDirectory ?? path.join(process.cwd(), 'runs'), runId, 'night-shift.log');
}

// Get the effects file path for a specific run ID
export function getEffectsPath(runId: string): string {
  return path.join(getRunDir(runId), 'effects.jsonl');
}

// Initialize the store
export async function initStore(): Promise<void> {
  await ensureRunsDir();
}