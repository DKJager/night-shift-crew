import path from 'node:path';
import os from 'node:os';
import { appendFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../../src/config.js';
import { runJob, type JobDependencies, type JobInput } from '../../src/job.js';
import { isInsideDirectory, isRealPathInside } from '../../src/path-safety.js';

// Use environment variable to avoid process.argv taint source
const directory = process.env.JOB_FIXTURE_DIRECTORY;
if (directory === undefined) throw new Error('JOB_FIXTURE_DIRECTORY environment variable is required.');

async function allowedFixtureDirectory(argument: string): Promise<string> {
  const resolved = path.resolve(argument);
  const canonical = await realpath(resolved);
  const temporaryRoot = await realpath(os.tmpdir());
  const runsRoot = path.resolve('runs');
  if (!await isRealPathInside(temporaryRoot, canonical) && !await isRealPathInside(runsRoot, canonical)) {
    console.error('Job fixture directory must be inside the system temporary directory or this repository\'s runs folder.');
    process.exit(1);
  }
  return canonical;
}

// Verify that the current working directory is allowed as a fixture directory
try {
  const validated = await allowedFixtureDirectory(directory);
  if (validated !== (await realpath(directory))) {
    console.error('Fixture directory must be validated.');
    process.exit(1);
  }
} catch (error) {
  console.error('Current directory is not an allowed fixture directory:', error);
  process.exit(1);
}

function insideWorktree(worktree: string, ...parts: string[]): string {
  const root = path.resolve(worktree);
  const target = path.resolve(root, ...parts);
  if (!isInsideDirectory(root, target)) throw new Error('Output path must stay inside the worktree.');
  return target;
}
const input: JobInput = {
  issueKey: 'S123', runId: 'crash-test', file: 'src/example.ts', instruction: 'Fix the one reported issue.',
};
const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'test-sonar-token', sonarProjectKey: 'owner_repository',
  githubToken: 'test-github-token', githubOwner: 'owner', githubRepo: 'repository', baseBranch: 'master',
  omegaApiKey: 'test-model-key', omegaModelEndpoint: 'https://models.example.test/v1',
  scoutModel: 'scout-model', fixerModel: 'fixer-model', reviewerModel: 'reviewer-model', reporterModel: 'reporter-model',
  fixerModelMaker: 'Maker A', reviewerModelMaker: 'Maker B', prepareTimeoutMs: 5000,
  maxHours: 1, maxFilesPerChange: 2, maxLinesPerChange: 20,
};
const recordCall = async (name: string, args: unknown[]): Promise<void> => {
  await appendFile(path.join(directory, 'calls.jsonl'), JSON.stringify({ name, args }) + '\n', 'utf8');
};
let worktreeReady = false;
const dependencies: Partial<JobDependencies> = {
  addWorktree: async (...args) => { await recordCall('addWorktree', args); await mkdir(args[1], { recursive: true }); worktreeReady = true; },
  createWorktree: async (...args) => { await recordCall('createWorktree', args); await mkdir(args[1], { recursive: true }); worktreeReady = true; },
  fetchNightlyBranch: async (...args) => { await recordCall('fetchNightlyBranch', args); },
  worktreeExists: async () => worktreeReady,
  removeWorktree: async () => { worktreeReady = false; },
  pruneWorktrees: async () => {},
  runTirion: async (...args) => { await recordCall('runTirion', args); return { exitCode: 0, summary: 'Fix delegated to Tirion.', sessionId: 'session-1' }; },
  runTests: async (...args) => { await recordCall('runTests', args); return true; },
  checkDiffLimits: async (...args) => { await recordCall('checkDiffLimits', args); return { withinLimits: true, files: 1, lines: 4 }; },
  checkChangedFiles: async (...args) => { await recordCall('checkChangedFiles', args); return true; },
  getDiffStats: async (...args) => { await recordCall('getDiffStats', args); return { files: 1, lines: 4 }; },
  getCommitSha: async () => '0123456789abcdef0123456789abcdef01234567',
  updatePullRequest: async () => {},
  getDiff: async (...args) => { await recordCall('getDiff', args); return 'diff --git a/src/example.ts b/src/example.ts\n+const fixed = true;'; },
  branchExistsOnOrigin: async (...args) => { await recordCall('branchExistsOnOrigin', args); return false; },
  commit: async (...args) => { await recordCall('commit', args); },
  push: async (...args) => { await recordCall('push', args); },
  findPullRequest: async (...args) => { await recordCall('findPullRequest', args); return null; },
  openPullRequest: async (...args) => { await recordCall('openPullRequest', args); return '17'; },
  mergePullRequest: async (...args) => { await recordCall('mergePullRequest', args); },
  getQualityGateStatus: async (...args) => { await recordCall('getQualityGateStatus', args); return true; },
  sleep: async () => {},
  gatePolls: 1,
};
const unused = (id: string) => functionModel({ id, respond: () => 'unused' });
const fixer = functionModel({ id: 'crew-fixer', respond: (_request, { call }) => call === 1
  ? { content: 'Delegating the fix.', toolCalls: [{ id: 'fix-call', name: 'run_tirion', arguments: {
    instruction: input.instruction, file: input.file, branch: 'crew/S123',
  } }] }
  : 'The fix was delegated to Tirion.' });
const reviewer = functionModel({ id: 'crew-reviewer', respond: async (request) => {
  const prompt = request.messages.map((message) => message.content).join('\n');
  await writeFile(path.join(directory, 'review-prompt.txt'), prompt, 'utf8');
  if (!prompt.includes('+const fixed = true;')) throw new Error('Reviewer did not receive the actual diff.');
  if (process.argv[2] !== 'resume') {
    await writeFile(path.join(directory, 'review.started'), process.pid.toString(), 'utf8');
    await new Promise(() => {});
  }
  return '{"approved":true,"reason":"Focused fix; local checks and SonarQube pass."}';
} });
const providers = [unused('crew-scout'), fixer, reviewer, unused('crew-reporter')];
try {
  const worktreeDir = path.join(directory, 'worktree');
  if (process.argv[2] === 'escape') {
    try {
      insideWorktree(worktreeDir, '../outside.jsonl');
      throw new Error('Path traversal was not rejected.');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Output path must stay inside the worktree.') throw error;
      process.exit(0);
    }
  }
  const result = await runJob(config, input, {
    checkpointDir: directory,
    worktreeDir,
    dependencies,
    providers,
  });
  const completedPath = insideWorktree(worktreeDir, 'completed.jsonl');
  await mkdir(worktreeDir, { recursive: true });
  await appendFile(completedPath, JSON.stringify(result) + '\n', 'utf8');
} catch (error) {
  await writeFile(path.join(directory, 'worker-error.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error) }, null, 2), 'utf8');
  process.exitCode = 1;
}
