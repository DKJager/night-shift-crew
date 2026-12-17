import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonlFile } from './store.js';

type Point = { id: string };
type Effect = { step: string; outcome: string; detail?: string };
type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Scenario = { point: string; directory: string; effects: Effect[]; result: { result: { status: string }; resumed: boolean } };
export type ChaosOptions = { quick?: boolean };

export function parseChaosArguments(args: string[]): ChaosOptions {
  if (args.some((argument) => argument !== '--quick')) throw new Error('Usage: npm run chaos -- [--quick]');
  return { quick: args.includes('--quick') };
}

export function selectKillPoints(points: string[], quick: boolean): string[] {
  if (!quick) return points;
  const categories = [
    (point: string) => point === 'checkpoint:0:after_superstep:input',
    (point: string) => /^checkpoint:[1-9]\d*:after_superstep:/.test(point),
    (point: string) => point.startsWith('checkpoint:') && point.includes(':finished:'),
    ...['intent', 'executed', 'done'].map((kind) => (point: string) => point.startsWith(`${kind}:`)),
  ];
  const selected = categories.map((matches) => points.find(matches));
  if (selected.some((point) => point === undefined)) throw new Error(`Quick mode requires one kill point of each of its six kinds; observed: ${points.join(', ')}`);
  return selected as string[];
}

function workerPath(): string {
  return fileURLToPath(new URL('../test/fixtures/chaos-worker.ts', import.meta.url));
}

function runWorker(directory: string, point?: string, resume = false): Promise<Exit> {
  const phase = point === undefined ? 'run' : `kill ${point}`;
  console.error(`CHAOS ${phase} start directory=${directory}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', workerPath()], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CHAOS_DIRECTORY: directory,
        PATH: `${path.join(directory, 'bin')}:${process.env.PATH ?? ''}`,
        ...(point === undefined ? {} : { CHAOS_KILL_POINT: point }),
        ...(resume ? { CHAOS_RESUME: '1' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    let error = '';
    child.stderr.on('data', (chunk: Buffer) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      console.error(`CHAOS ${phase} exit pid=${child.pid ?? -1} code=${code ?? 'null'} signal=${signal ?? 'null'}`);
      if (code === 0 || signal === 'SIGKILL') resolve({ code, signal });
      else void readFailure(directory).then((failure) => reject(new Error(
        `Chaos worker failed (${code ?? signal}) at ${point ?? 'discovery'}: ${error}\n${failure}`,
      )));
    });
  });
}

async function readFailure(directory: string): Promise<string> {
  try { return await readFile(path.join(directory, 'failure.json'), 'utf8'); }
  catch { return 'No worker failure record.'; }
}

async function scenario(point: string, directory: string): Promise<Scenario> {
  await rm(path.join(directory, 'failure.json'), { force: true });
  await runWorker(directory, undefined, true);
  const effects = await readJsonlFile<Effect>(path.join(directory, 'run', 'effects.jsonl'));
  const result = JSON.parse(await readFile(path.join(directory, 'result.json'), 'utf8')) as Scenario['result'];
  const completedSteps = effects.filter((effect) => effect.step !== 'effect');
  for (const step of ['pick', 'fix', 'check', 'publish', 'gate', 'review', 'settle']) {
    if (completedSteps.filter((effect) => effect.step === step).length !== 1) {
      throw new Error(`${point}: step ${step} did not finish exactly once.`);
    }
  }
  for (const name of ['worktree', 'tirion', 'commit', 'push', 'open_pull_request', 'merge', 'cleanup', 'update_evidence']) {
    const done = effects.filter((effect) => effect.step === 'effect' && effect.detail === name && effect.outcome === 'done');
    if (done.length !== 1) throw new Error(`${point}: effect ${name} has ${done.length} done records.`);
  }
  if (result.result.status !== 'merged' || result.resumed !== true) throw new Error(`${point}: job was lost or did not resume.`);
  const tirionRuns = await readJsonlFile(path.join(directory, 'tirion-runs.jsonl'));
  if (tirionRuns.length !== 1) throw new Error(`${point}: Tirion ran ${tirionRuns.length} times.`);
  return { point, directory, effects, result };
}

export async function runChaos(options: ChaosOptions = {}): Promise<void> {
  const startedAt = Date.now();
  await mkdir(path.join(process.cwd(), 'runs'), { recursive: true });
  const root = await mkdtemp(path.join(process.cwd(), 'runs', 'chaos-'));
  let passed = false;
  try {
    const discovery = path.join(root, 'discovery');
    await mkdir(discovery, { recursive: true });
    await runWorker(discovery);
    const observed = new Set<string>();
    let points = selectKillPoints(
      [...new Set((await readJsonlFile<Point>(path.join(discovery, 'kill-points.jsonl'))).map((point) => point.id))],
      options.quick ?? false,
    );
    if (points.length === 0) throw new Error('Discovery observed no kill points.');
    while (true) {
      const point = points.find((candidate) => !observed.has(candidate));
      if (point === undefined) break;
      const directory = path.join(root, `kill-${observed.size}`);
      await mkdir(directory, { recursive: true });
      const killed = await runWorker(directory, point);
      if (killed.signal !== 'SIGKILL') throw new Error(`${point}: worker exited before its kill point (${killed.code ?? killed.signal}); ${await readFailure(directory)}`);
      const recovered = await scenario(point, directory);
      const fresh = [...new Set((await readJsonlFile<Point>(path.join(recovered.directory, 'kill-points.jsonl'))).map((entry) => entry.id))];
      points = options.quick === true ? points : [...new Set([...points, ...fresh])];
      observed.add(point);
      console.log(`PASS ${point} — ${recovered.result.result.status}; no duplicate effects; job resumed`);
    }
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`Pull-the-plug proof passed: ${points.length} kill points in ${elapsed}s.`);
    passed = true;
  } catch (error) {
    console.error(`Chaos artifacts retained at ${root}`);
    throw error;
  } finally {
    if (passed) await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runChaos(parseChaosArguments(process.argv.slice(2)));
}
