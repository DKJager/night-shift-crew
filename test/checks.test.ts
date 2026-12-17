import { test } from 'node:test';
import { equal, deepEqual, rejects } from 'node:assert';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setExecFileImplementation } from '../src/git.js';

const realExecFile = promisify(execFileCallback);
import { runTests, checkDiffLimits, checkChangedFiles, prepareWorktree, setImplementations, withExecFileImplementation } from '../src/checks.js';

// Store original env
const originalEnv = process.env;

// Set up environment variables before running tests
process.env.SONAR_HOST = 'https://sonarqube.example.com';
process.env.SONAR_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'github-token';
process.env.GITHUB_OWNER = 'test-owner';
process.env.GITHUB_REPO = 'test-repo';
process.env.OMEGA_API_KEY = 'omega-key';
process.env.OMEGA_MODEL_ENDPOINT = 'https://api.openai.com/v1';
process.env.MAX_HOURS = '8';
process.env.MAX_FILES_PER_CHANGE = '10';
process.env.MAX_LINES_PER_CHANGE = '100';
process.env.SCOUT_MODEL = 'scout-model';
process.env.FIXER_MODEL = 'fixer-model';
process.env.REVIEWER_MODEL = 'reviewer-model';
process.env.REPORTER_MODEL = 'reporter-model';
process.env.FIXER_MODEL_MAKER = 'Maker A';
process.env.REVIEWER_MODEL_MAKER = 'Maker B';

test.afterEach(() => {
  setImplementations({ execFile: realExecFile });
  setExecFileImplementation(realExecFile);
});

async function repository(context: { after: (callback: () => Promise<void>) => void }): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-real-git-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  await realExecFile('git', ['init', '--quiet'], { cwd: directory });
  await realExecFile('git', ['config', 'user.email', 'test@example.invalid'], { cwd: directory });
  await realExecFile('git', ['config', 'user.name', 'Test'], { cwd: directory });
  await writeFile(path.join(directory, 'README.md'), 'initial\n');
  await realExecFile('git', ['add', 'README.md'], { cwd: directory });
  await realExecFile('git', ['commit', '--quiet', '-m', 'initial'], { cwd: directory });
  return directory;
}

test('REAL git: an untracked test file is rejected after staging', async (context) => {
  const directory = await repository(context);
  await mkdir(path.join(directory, 'test'), { recursive: true });
  await writeFile(path.join(directory, 'test', 'new.test.ts'), 'bad\n');
  await rejects(() => checkChangedFiles(10000, directory), /test\/new.test.ts/);
});

test('REAL git: an untracked CI file is rejected after staging', async (context) => {
  const directory = await repository(context);
  await mkdir(path.join(directory, '.github', 'workflows'), { recursive: true });
  await writeFile(path.join(directory, '.github', 'workflows', 'bad.yml'), 'on: push\n');
  await rejects(() => checkChangedFiles(10000, directory), /\.github\/workflows\/bad.yml/);
});

test('REAL git: an untracked 500-line file exceeds the line limit', async (context) => {
  const directory = await repository(context);
  await writeFile(path.join(directory, 'large.ts'), 'line\n'.repeat(500));
  const result = await checkDiffLimits(10, 499, 10000, directory);
  deepEqual(result, { withinLimits: false, files: 1, lines: 500 });
});

test('REAL git: an added binary file is refused even within file and line limits', async (context) => {
  const directory = await repository(context);
  await writeFile(path.join(directory, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));
  const result = await checkDiffLimits(100, 100_000, 10000, directory);
  equal(result.withinLimits, false);
  equal(result.files, 1);
  equal(result.lines, 0);
  deepEqual(result.binaryFiles, ['image.png']);
});

test('REAL git: a changed binary file is refused even within file and line limits', async (context) => {
  const directory = await repository(context);
  await writeFile(path.join(directory, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  await realExecFile('git', ['add', 'image.png'], { cwd: directory });
  await realExecFile('git', ['commit', '--quiet', '-m', 'add image'], { cwd: directory });
  await writeFile(path.join(directory, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  const result = await checkDiffLimits(100, 100_000, 10000, directory);
  equal(result.withinLimits, false);
  deepEqual(result.binaryFiles, ['image.png']);
});

test('prepareWorktree runs the configured command in the worktree with its own timeout', async () => {
  let received: unknown;
  await withExecFileImplementation((async (...args: unknown[]) => {
    received = args;
    return { stdout: '', stderr: '' };
  }) as unknown as Parameters<typeof withExecFileImplementation>[0], async () => {
    equal(await prepareWorktree('npm ci', 1234, '/worktree'), true);
  });
  deepEqual(received, ['sh', ['-c', 'npm ci'], { timeout: 1234, cwd: '/worktree' }]);
  await withExecFileImplementation((async () => { throw new Error('npm ci failed'); }) as unknown as Parameters<typeof withExecFileImplementation>[0], async () => {
    equal(await prepareWorktree('npm ci', 1234, '/worktree'), false);
  });
});

test('runTests should execute npm test successfully', async () => {
  let execCalledWith: any = null;
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    execCalledWith = { command, args, options };
    return { stdout: 'test output', stderr: '' };
  };
  
  await withExecFileImplementation(mockExecFile as any, async () => {

  const result = await runTests();
  
  deepEqual(execCalledWith, {
    command: 'npm',
    args: ['test'],
    options: { timeout: 300000 }
  });
  
    equal(result, true);
  });
});

test('runTests should return false on test failure', async () => {
  const mockExecFile = async () => {
    throw new Error('Test failed');
  };
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    const result = await runTests();
    equal(result, false);
  });
});

test('checkDiffLimits should parse git diff stats correctly', async () => {
  const mockExecFile = async () => ({
    stdout: '10\t5\tsrc/a.ts\n0\t0\tsrc/b.ts'
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    const result = await checkDiffLimits(5, 20);
    deepEqual(result, {
      withinLimits: true,
      files: 2,
      lines: 15
    });
  });
});

test('checkDiffLimits should detect when limits are exceeded', async () => {
  const mockExecFile = async () => ({
    stdout: Array.from({ length: 15 }, (_, i) => `10\t0\tsrc/${i}.ts`).join('\n')
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    const result = await checkDiffLimits(10, 100);
    deepEqual(result, {
      withinLimits: false,
      files: 15,
      lines: 150
    });
  });
});

test('checkChangedFiles should allow valid file changes', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\nsrc/utils.ts'
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    const result = await checkChangedFiles();
    equal(result, true);
  });
});

test('checkChangedFiles should reject changes to test files', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\ntest/index.test.ts'
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    await rejects(
      () => checkChangedFiles(),
      /Changes to test files are not allowed: test\/index.test.ts/
    );
  });
});

test('checkChangedFiles should reject changes to lockfiles', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\npackage-lock.json'
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    await rejects(
      () => checkChangedFiles(),
      /Changes to lockfiles are not allowed: package-lock.json/
    );
  });
});

test('checkChangedFiles should reject changes to CI config', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\n.github/workflows/ci.yml'
  });
  
  await withExecFileImplementation(mockExecFile as any, async () => {

    await rejects(
      () => checkChangedFiles(),
      /Changes to CI configuration are not allowed: .github\/workflows\/ci.yml/
    );
  });
});