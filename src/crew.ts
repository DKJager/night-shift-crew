// Night loop implementation
// Implements the night loop: scout, then jobs one at a time until MAX_HOURS, 
// rescan when the list is empty, resume first on start

import { Config } from './config.js';

export async function runNightShift(config: Config): Promise<void> {
  // TODO: Implement night shift loop
  throw new Error('Not implemented');
}

export async function resumeNightShift(config: Config): Promise<void> {
  // TODO: Implement night shift resumption
  throw new Error('Not implemented');
}