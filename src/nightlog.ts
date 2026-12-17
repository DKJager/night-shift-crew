import fs from 'fs/promises';
import path from 'path';
import { getLogPath, getRunDir } from './store.js';

// Log an event to the night shift log file
export async function logEvent(
  runId: string,
  jobKey: string | null,
  step: string,
  outcome: string,
  runsDirectory?: string,
): Promise<void> {
  const logPath = getLogPath(runId, runsDirectory);
  const dir = path.dirname(logPath);
  await fs.mkdir(dir, { recursive: true });
  
  const timestamp = new Date().toISOString();
  const jobPart = jobKey ? ` [${jobKey}]` : '';
  const line = `${timestamp}${jobPart} ${step}: ${outcome}\n`;
  
  await fs.appendFile(logPath, line, 'utf8');
}

// Log a heartbeat message
export async function logHeartbeat(runId: string, runsDirectory?: string): Promise<void> {
  await logEvent(runId, null, 'HEARTBEAT', 'Still working', runsDirectory);
}

// Start a periodic heartbeat
export function startHeartbeat(runId: string, intervalMinutes: number = 5, runsDirectory?: string): NodeJS.Timeout {
  return setInterval(() => {
    logHeartbeat(runId, runsDirectory).catch(error => {
      console.error('Failed to log heartbeat:', error);
    });
  }, intervalMinutes * 60 * 1000);
}

// Stop the heartbeat
export function stopHeartbeat(intervalId: NodeJS.Timeout): void {
  clearInterval(intervalId);
}