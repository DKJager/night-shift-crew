#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, type Config } from './config.js';
import { currentShift, resumeNightShift, runNightShift, type ShiftState } from './crew.js';
import { writeMorningReports } from './report.js';
import { isRealPathInside } from './path-safety.js';

export interface CliDependencies {
  loadConfig: () => Config;
  start: (config: Config) => Promise<void>;
  resume: (config: Config) => Promise<void>;
  currentShift: () => Promise<ShiftState | null>;
  writeReports: (runId: string) => Promise<{ markdownPath: string; htmlPath: string }>;
}

function dependencies(overrides: Partial<CliDependencies>): CliDependencies {
  return {
    loadConfig,
    start: runNightShift,
    resume: resumeNightShift,
    currentShift,
    writeReports: writeMorningReports,
    ...overrides,
  };
}

async function checkedRunId(argument: string): Promise<string> {
  const runsDirectory = path.resolve('runs');
  const resolved = path.resolve(runsDirectory, argument);
  if (!await isRealPathInside(runsDirectory, resolved)) throw new Error('Run ID must identify a directory inside this repository\'s runs folder.');
  return argument;
}

export async function runCli(args: readonly string[] = process.argv.slice(2), overrides: Partial<CliDependencies> = {}): Promise<string> {
  const deps = dependencies(overrides);
  const command = args[0] ?? 'start';
  if (command === 'status') {
    const state = await deps.currentShift();
    return state === null ? 'No night shift has been recorded.' : JSON.stringify(state, null, 2);
  }
  if (command === 'report') {
    const state = args[1] === undefined ? await deps.currentShift() : null;
    const runId = args[1] ?? state?.runId;
    if (runId === undefined) throw new Error('No run to report. Start a shift or pass a run ID.');
    const result = await deps.writeReports(await checkedRunId(runId));
    return `Morning report written:\n${result.markdownPath}\n${result.htmlPath}`;
  }
  if (command !== 'start' && command !== 'resume') throw new Error(`Unknown command: ${command}. Use start, resume, report, or status.`);
  const config = deps.loadConfig();
  if (command === 'start') await deps.start(config);
  else await deps.resume(config);
  const state = await deps.currentShift();
  return `${command === 'start' ? 'Finished' : 'Resumed'} night shift${state === null ? '' : ` ${state.runId}`}.`;
}

async function main(): Promise<void> {
  try {
    console.log(await runCli());
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
