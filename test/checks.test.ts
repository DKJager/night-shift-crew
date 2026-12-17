import { test } from 'node:test';
import { equal, deepEqual, rejects } from 'node:assert';
import { 
  runTests, 
  checkDiffLimits, 
  checkChangedFiles,
  setImplementations
} from '../src/checks.js';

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
process.env.TIRION_ACCESS_TOKEN = 'tirion-token';
process.env.MAX_HOURS = '8';
process.env.MAX_FILES_PER_CHANGE = '10';
process.env.MAX_LINES_PER_CHANGE = '100';

test('runTests should execute npm test successfully', async () => {
  let execCalledWith: any = null;
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    execCalledWith = { command, args, options };
    return { stdout: 'test output', stderr: '' };
  };
  
  setImplementations({ execFile: mockExecFile as any });
  
  const result = await runTests();
  
  deepEqual(execCalledWith, {
    command: 'npm',
    args: ['test'],
    options: { timeout: 300000 }
  });
  
  equal(result, true);
});

test('runTests should return false on test failure', async () => {
  const mockExecFile = async () => {
    throw new Error('Test failed');
  };
  
  setImplementations({ execFile: mockExecFile as any });
  
  const result = await runTests();
  equal(result, false);
});

test('checkDiffLimits should parse git diff stats correctly', async () => {
  const mockExecFile = async () => ({
    stdout: ' 2 files changed, 10 insertions(+), 5 deletions(-)'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  const result = await checkDiffLimits(5, 20);
  deepEqual(result, {
    withinLimits: true,
    files: 2,
    lines: 15
  });
});

test('checkDiffLimits should detect when limits are exceeded', async () => {
  const mockExecFile = async () => ({
    stdout: ' 15 files changed, 100 insertions(+), 50 deletions(-)'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  const result = await checkDiffLimits(10, 100);
  deepEqual(result, {
    withinLimits: false,
    files: 15,
    lines: 150
  });
});

test('checkChangedFiles should allow valid file changes', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\nsrc/utils.ts'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  const result = await checkChangedFiles();
  equal(result, true);
});

test('checkChangedFiles should reject changes to test files', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\ntest/index.test.ts'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  await rejects(
    () => checkChangedFiles(),
    /Changes to test files are not allowed: test\/index.test.ts/
  );
});

test('checkChangedFiles should reject changes to lockfiles', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\npackage-lock.json'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  await rejects(
    () => checkChangedFiles(),
    /Changes to lockfiles are not allowed: package-lock.json/
  );
});

test('checkChangedFiles should reject changes to CI config', async () => {
  const mockExecFile = async () => ({
    stdout: 'src/index.ts\n.github/workflows/ci.yml'
  });
  
  setImplementations({ execFile: mockExecFile as any });
  
  await rejects(
    () => checkChangedFiles(),
    /Changes to CI configuration are not allowed: .github\/workflows\/ci.yml/
  );
});