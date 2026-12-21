import { test } from 'node:test';
import { deepEqual, equal, rejects } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { addWorktree, branchExistsOnOrigin, removeWorktree, getDiff, getDiffStats, commit, fetchNightlyBranch, push, setExecFileImplementation } from '../src/git.js';

test.afterEach(() => setExecFileImplementation(promisify(execFile)));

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

test('addWorktree should execute git worktree add command', async () => {
  let executedCommand: any = null;
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    executedCommand = { command, args, options };
    return { stdout: '', stderr: '' };
  };
  
  setExecFileImplementation(mockExecFile as any);
  
  await addWorktree('test-branch', '/tmp/test-path');
  
  deepEqual(executedCommand, {
    command: 'git',
    args: ['worktree', 'add', '/tmp/test-path', 'test-branch'],
    options: { timeout: 30000 }
  });
});

test('addWorktree should throw error on failure', async () => {
  const mockExecFile = async () => {
    throw new Error('Git command failed');
  };
  
  setExecFileImplementation(mockExecFile as any);
  
  await rejects(
    () => addWorktree('test-branch', '/tmp/test-path'),
    /Failed to add worktree: Git command failed/
  );
});

test('removeWorktree should execute git worktree remove command', async () => {
  let executedCommand: any = null;
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    executedCommand = { command, args, options };
    return { stdout: '', stderr: '' };
  };
  
  setExecFileImplementation(mockExecFile as any);
  
  await removeWorktree('/tmp/test-path');
  
  deepEqual(executedCommand, {
    command: 'git',
    args: ['worktree', 'remove', '--force', '/tmp/test-path'],
    options: { timeout: 30000 }
  });
});

test('getDiffStats should parse git diff output', async () => {
  const mockExecFile = async (_command: string, args: string[]) => ({
    stdout: args.includes('--numstat') ? '10\t5\tsrc/a.ts\n0\t0\tsrc/b.ts' : ''
  });
  
  setExecFileImplementation(mockExecFile as any);
  
  const stats = await getDiffStats();
  deepEqual(stats, { files: 2, lines: 15 });
});

test('getDiff reads the actual staged patch in the target worktree', async () => {
  let executedCommand: { command: string; args: string[]; options: object } | undefined;
  setExecFileImplementation((async (command: string, args: string[], options: object) => {
    executedCommand = { command, args, options };
    return { stdout: 'diff --git a/src/a.ts b/src/a.ts\n+fixed', stderr: '' };
  }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  equal(await getDiff(4000, '/worktree'), 'diff --git a/src/a.ts b/src/a.ts\n+fixed');
  deepEqual(executedCommand, { command: 'git', args: ['diff', '--cached', '--no-ext-diff', '--no-color'], options: { timeout: 4000, cwd: '/worktree' } });
});

test('branchExistsOnOrigin distinguishes a remote branch, absence, and lookup failure', async () => {
  const calls: unknown[][] = [];
  setExecFileImplementation((async (...args: unknown[]) => {
    calls.push(args);
    return { stdout: 'abc123\trefs/heads/crew/S123\n', stderr: '' };
  }) as Parameters<typeof setExecFileImplementation>[0]);
  equal(await branchExistsOnOrigin('crew/S123', 4000, '/repo'), true);
  deepEqual(calls[0]?.slice(0, 3), ['git', ['ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/crew/S123'], { timeout: 4000, cwd: '/repo' }]);
  setExecFileImplementation((async () => { throw Object.assign(new Error('not found'), { code: 2 }); }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  equal(await branchExistsOnOrigin('crew/missing'), false);
  setExecFileImplementation((async () => { throw new Error('network failed'); }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  await rejects(() => branchExistsOnOrigin('crew/S123'), /Failed to check remote branch: network failed/);
});

test('commit should execute git add and git commit commands', async () => {
  const executedCommands: any[] = [];
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    executedCommands.push({ command, args, options });
    return { stdout: '', stderr: '' };
  };
  
  setExecFileImplementation(mockExecFile as any);
  
  await commit('Test commit message');
  
  deepEqual(executedCommands, [
    {
      command: 'git',
      args: ['-c', 'user.name=Night Shift Crew', '-c', 'user.email=night-shift-crew@users.noreply.github.com', 'add', '-A'],
      options: { timeout: 30000 }
    },
    {
      command: 'git',
      args: ['-c', 'user.name=Night Shift Crew', '-c', 'user.email=night-shift-crew@users.noreply.github.com', 'commit', '-m', 'Test commit message'],
      options: { timeout: 30000 }
    }
  ]);
});

test('an App-authenticated HTTPS push uses the current installation token without persisting or logging it', async (context) => {
  const auth = await import('../src/github-auth.js');
  auth.setGitHubTokenProviderOptions({
    fetch: (async () => ({ ok: true, json: async () => ({ token: 'test-secret-token', expires_at: '2026-04-03T01:00:00Z' }) })) as unknown as typeof fetch,
    signJwt: () => 'test-jwt',
    readKeyFile: async () => 'test-key-not-used-by-injected-signer',
  });
  context.after(() => { auth.setGitHubTokenProviderOptions({}); });
  const executed: Array<{ command: string; args: string[]; options: object }> = [];
  setExecFileImplementation((async (command: string, args: string[], options: object) => {
    executed.push({ command, args, options });
    if (args[0] === 'remote') return { stdout: 'https://github.com/owner/repo.git\n', stderr: '' };
    throw new Error(`Git rejected ${args[1]}`);
  }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  await rejects(
    () => push('crew/S123', 60000, '/repo', { githubOwner: 'owner', githubRepo: 'repo', githubToken: undefined, githubAppId: '123', githubAppInstallationId: '456', githubAppKeyFile: '/test-only/key.pem' }),
    /Failed to push: Git rejected -u/,
  );
  equal(executed.some((entry) => entry.args[0] === 'config'), false, 'push never persists credentials in git config');
  equal(executed[0]?.args.join(' '), 'remote get-url origin');
  equal(executed[1]?.args[0], 'push');
  equal(executed[1]?.args[1], '-u');
  const pushUrl = new URL(executed[1]?.args[2] as string);
  equal(pushUrl.username, 'x-access-token');
  equal(pushUrl.password, 'test-secret-token');
  equal(pushUrl.host, 'github.com');
  equal(pushUrl.pathname, '/owner/repo.git');
  deepEqual(executed[1]?.args.slice(3), ['crew/S123']);
  const pushEnvironment = (executed[1]?.options as { env?: Record<string, string> }).env;
  equal(pushEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
  equal(pushEnvironment?.GIT_CONFIG_VALUE_0, '');
  equal(pushEnvironment?.GIT_TERMINAL_PROMPT, '0');
});

test('nightly fetch uses an explicit remote-tracking refspec', async () => {
  let executedCommand: { command: string; args: string[]; options: object } | undefined;
  setExecFileImplementation((async (command: string, args: string[], options: object) => {
    executedCommand = { command, args, options };
    return { stdout: '', stderr: '' };
  }) as unknown as Parameters<typeof setExecFileImplementation>[0]);
  await fetchNightlyBranch('night/2026-12-21', 4000, '/repo');
  deepEqual(executedCommand, {
    command: 'git',
    args: ['fetch', 'origin', '+refs/heads/night/2026-12-21:refs/remotes/origin/night/2026-12-21'],
    options: { timeout: 4000, cwd: '/repo' },
  });
});

test('push should execute git push command', async () => {
  let executedCommand: any = null;
  
  const mockExecFile = async (command: string, args: string[], options: any) => {
    executedCommand = { command, args, options };
    return { stdout: '', stderr: '' };
  };
  
  setExecFileImplementation(mockExecFile as any);
  
  await push('test-branch');
  
  deepEqual(executedCommand, {
    command: 'git',
    args: ['push', '-u', 'origin', 'test-branch'],
    options: { timeout: 60000 }
  });
});