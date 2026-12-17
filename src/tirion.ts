// Tirion integration
// Runs `tirion --prompt @file --format jsonl --access workspace` with timeout and allow-listed environment
import { spawn } from 'child_process';

export interface TirionResult {
  sessionId: string;
  summary: string;
  exitCode: number;
}

// For testing - allow injection of spawn implementation
let spawnImpl = spawn;

export function setSpawnImplementation(impl: typeof spawn): void {
  spawnImpl = impl;
}

export async function runTirion(promptFile: string, timeoutMs: number, cwd?: string): Promise<TirionResult> {
  return new Promise((resolve, reject) => {
    // Allow-listed environment variables
    const env = {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TIRION_ACCESS_TOKEN: process.env.TIRION_ACCESS_TOKEN || ''
    };
    
    const child = spawnImpl('tirion', [
      '--prompt', `@${promptFile}`,
      '--format', 'jsonl',
      '--access', 'workspace'
    ], {
      env,
      timeout: timeoutMs,
      ...(cwd === undefined ? {} : { cwd })
    });
    
    let stdoutData = '';
    let stderrData = '';
    
    child.stdout?.on('data', (data) => {
      stdoutData += data.toString();
    });
    
    child.stderr?.on('data', (data) => {
      stderrData += data.toString();
    });
    
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Tirion command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    
    child.on('close', (code) => {
      clearTimeout(timeout);
      try {
        // Parse the last JSONL line for result
        const lines = stdoutData.trim().split('\n');
        const lastLine = lines[lines.length - 1];
        
        if (lastLine) {
          const result = JSON.parse(lastLine);
          resolve({
            sessionId: result.sessionId || '',
            summary: result.summary || '',
            exitCode: code ?? 1
          });
        } else {
          resolve({
            sessionId: '',
            summary: `Command completed with exit code ${code}. Stderr: ${stderrData}`,
            exitCode: code ?? 1
          });
        }
      } catch (parseError) {
        resolve({
          sessionId: '',
          summary: `Command completed with exit code ${code}. Output parsing failed: ${parseError instanceof Error ? parseError.message : String(parseError)}. Stderr: ${stderrData}`,
          exitCode: code ?? 1
        });
      }
    });
    
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`Failed to run tirion: ${error.message}`));
    });
  });
}