// Tirion integration
// Runs `tirion --prompt @file --format jsonl --access workspace` with timeout and allow-listed environment

export interface TirionResult {
  sessionId: string;
  summary: string;
  exitCode: number;
}

export async function runTirion(promptFile: string, timeoutMs: number): Promise<TirionResult> {
  // TODO: Implement actual tirion command execution
  throw new Error('Not implemented');
}