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
    // Tirion reads its own configuration from HOME; only explicitly supported variables pass through.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
    };
    for (const name of ['TIRION_VORTEX_TOKEN', 'TIRION_VORTEX_CLOUD', 'TIRION_VORTEX_ORGANIZATION', 'TIRION_VORTEX_PROJECT']) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    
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
      let sessionId = '';
      const text: string[] = [];
      let outcome = '';
      try {
        for (const line of stdoutData.split('\n')) {
          if (line.trim() === '') continue;
          const event: unknown = JSON.parse(line);
          if (typeof event !== 'object' || event === null) continue;
          const type = 'type' in event && typeof event.type === 'string' ? event.type : '';
          const data = 'data' in event && typeof event.data === 'object' && event.data !== null ? event.data : {};
          if (type === 'stream_header' && 'session_id' in data && typeof data.session_id === 'string') sessionId = data.session_id;
          if (type === 'text_delta' && typeof data === 'string') text.push(data);
          if (type === 'completed' && 'text' in data && typeof data.text === 'string' && text.length === 0) text.push(data.text);
          if (type === 'run_outcome' && 'outcome' in data && typeof data.outcome === 'object' && data.outcome !== null && 'status' in data.outcome && typeof data.outcome.status === 'string') outcome = data.outcome.status;
        }
        const failed = code !== 0 || outcome !== 'completed' || text.length === 0;
        resolve({
          sessionId,
          summary: failed
            ? `Tirion did not complete successfully (exit code ${code ?? 1}, outcome ${outcome || 'missing'}). ${text.join('')} Stderr: ${stderrData}`
            : text.join(''),
          exitCode: code ?? 1,
        });
      } catch (parseError) {
        resolve({
          sessionId,
          summary: `Tirion stream parsing failed: ${parseError instanceof Error ? parseError.message : String(parseError)}. Stderr: ${stderrData}`,
          exitCode: code === 0 ? 1 : code ?? 1,
        });
      }
    });
    
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`Failed to run tirion: ${error.message}`));
    });
  });
}