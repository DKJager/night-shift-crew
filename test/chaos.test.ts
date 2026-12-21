import { deepEqual, equal, match, rejects } from 'node:assert';
import { spawn } from 'node:child_process';
import { access, copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { parseChaosArguments, selectKillPoints } from '../src/chaos.js';

const points = [
  'checkpoint:0:after_superstep:input',
  'intent:worktree',
  'executed:worktree',
  'done:worktree',
  'checkpoint:1:after_superstep:pick',
  'intent:tirion',
  'executed:tirion',
  'done:tirion',
  'checkpoint:2:after_superstep:fix',
  'checkpoint:7:finished:settle',
];

test('quick chaos mode selects exactly one kill point of each kind', () => {
  deepEqual(selectKillPoints(points, true), [
    'checkpoint:0:after_superstep:input',
    'checkpoint:1:after_superstep:pick',
    'checkpoint:7:finished:settle',
    'intent:worktree',
    'executed:worktree',
    'done:worktree',
  ]);
});

test('full chaos mode keeps every discovered kill point', () => {
  deepEqual(selectKillPoints(points, false), points);
});

test('quick chaos mode fails if a required kind was not observed', async () => {
  await rejects(async () => selectKillPoints(points.filter((point) => !point.startsWith('executed:')), true),
    /Quick mode requires one kill point of each of its six kinds/);
});

test('chaos arguments accept quick mode and reject unknown flags', async () => {
  deepEqual(parseChaosArguments([]), { quick: false });
  deepEqual(parseChaosArguments(['--quick']), { quick: true });
  equal(parseChaosArguments(['--quick', '--quick']).quick, true);
  await rejects(async () => parseChaosArguments(['--unknown']), /Usage: npm run chaos -- \[--quick\]/);
});

test('quick chaos runs from a clean clone without a runs directory', { timeout: 120_000 }, async (context) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'night-shift-chaos-clone-'));
  const directory = path.join(parent, 'clone');
  const execute = promisify(execFile);
  context.after(() => rm(parent, { recursive: true, force: true }));
  await execute('git', ['clone', '--quiet', '--no-hardlinks', process.cwd(), directory], { timeout: 15_000 });
  await copyFile(path.resolve('src/chaos.ts'), path.join(directory, 'src', 'chaos.ts'));
  await copyFile(path.resolve('test/fixtures/chaos-worker.ts'), path.join(directory, 'test', 'fixtures', 'chaos-worker.ts'));
  // Keep this integration test offline; the clone itself contains no runtime data.
  await symlink(path.resolve('node_modules'), path.join(directory, 'node_modules'), 'dir');
  // Tracked run evidence is not working state in a fresh target clone.
  await rm(path.join(directory, 'runs'), { recursive: true, force: true });
  await rejects(access(path.join(directory, 'runs')), { code: 'ENOENT' });

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve, reject) => {
    const child = spawn('npm', ['run', 'chaos', '--', '--quick'], {
      cwd: directory,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 110_000,
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, output }));
  });
  equal(result.code, 0, result.output);
  equal(result.signal, null, result.output);
  equal((result.output.match(/^PASS /gm) ?? []).length, 6, result.output);
  match(result.output, /Pull-the-plug proof passed: 6 kill points in \d+\.\d+s\./);
  await access(path.join(directory, 'runs'));
});
