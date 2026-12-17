// Job workflow implementation
// Implements the workflow: pick -> fix (Tirion) -> check (tests + diff limits) -> 
// publish (push branch, open PR) -> gate (wait for SonarQube) -> review -> settle (merge, leave open, or drop)

import { Config } from './config.js';

export interface JobCheckpoint {
  jobId: string;
  step: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export async function saveCheckpoint(checkpoint: JobCheckpoint): Promise<void> {
  // TODO: Implement checkpoint saving
  throw new Error('Not implemented');
}

export async function resumeJob(jobId: string, config: Config): Promise<void> {
  // TODO: Implement job resumption from checkpoint
  throw new Error('Not implemented');
}