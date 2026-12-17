import { test } from 'node:test';
import { deepEqual, equal, rejects } from 'node:assert';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { runTirion, setSpawnImplementation } from '../src/tirion.js';

class MockChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill(): void { setTimeout(() => this.emit('close', 1), 0); }
}

function output(stream: string, code = 0): typeof runTirion extends never ? never : ReturnType<typeof runTirion> {
  const child = new MockChildProcess();
  setSpawnImplementation((() => {
    setTimeout(() => {
      child.stdout.emit('data', stream);
      child.emit('close', code);
    }, 0);
    return child;
  }) as unknown as unknown as Parameters<typeof setSpawnImplementation>[0]);
  return runTirion('test-prompt.txt', 5000);
}

test('parses the recorded Tirion JSONL stream and passes only its supported environment', async (context) => {
  const oldEnvironment = process.env;
  context.after(() => { process.env = oldEnvironment; });
  process.env = {
    ...oldEnvironment,
    TIRION_ACCESS_TOKEN: 'must-not-pass',
    TIRION_VORTEX_TOKEN: 'vortex-token',
    TIRION_VORTEX_CLOUD: 'https://sonarcloud.io',
    TIRION_VORTEX_ORGANIZATION: 'organization',
    TIRION_VORTEX_PROJECT: 'project',
    UNRELATED_SECRET: 'must-not-pass',
  };
  let options: { env: NodeJS.ProcessEnv } | undefined;
  const child = new MockChildProcess();
  const fixture = await readFile(new URL('./fixtures/tirion-stream.jsonl', import.meta.url), 'utf8');
  setSpawnImplementation(((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
    options = spawnOptions;
    setTimeout(() => {
      child.stdout.emit('data', fixture);
      child.emit('close', 0);
    }, 0);
    return child;
  }) as unknown as unknown as Parameters<typeof setSpawnImplementation>[0]);
  const result = await runTirion('test-prompt.txt', 5000);
  equal(result.sessionId, 'sess_cb4d558ceb3278eb');
  equal(result.summary, 'The constant `a` in `a.mjs` has been successfully renamed to `answer`.');
  equal(result.exitCode, 0);
  deepEqual(options?.env, {
    PATH: oldEnvironment.PATH || '', HOME: oldEnvironment.HOME || '',
    TIRION_VORTEX_TOKEN: 'vortex-token', TIRION_VORTEX_CLOUD: 'https://sonarcloud.io',
    TIRION_VORTEX_ORGANIZATION: 'organization', TIRION_VORTEX_PROJECT: 'project',
  });
});

test('omits unset Vortex variables and never guesses old result field names', async () => {
  const result = await output('{"sessionId":"wrong","summary":"guessed"}\n');
  equal(result.sessionId, '');
  equal(result.summary.includes('did not complete successfully'), true);
});

test('a non-zero process exit and malformed JSON are failed fixes', async () => {
  const stream = '{"type":"stream_header","data":{"session_id":"s"}}\n{"type":"completed","data":{"text":"done"}}\n{"type":"run_outcome","data":{"outcome":{"status":"completed"}}}\n';
  equal((await output(stream, 1)).exitCode, 1);
  const malformed = await output('invalid json\n');
  equal(malformed.exitCode, 1);
  equal(malformed.summary.includes('stream parsing failed'), true);
});

test('a non-completed run outcome is not reported as a successful summary', async () => {
  const stream = '{"type":"completed","data":{"text":"claimed success"}}\n{"type":"run_outcome","data":{"outcome":{"status":"failed"}}}\n';
  const result = await output(stream);
  equal(result.summary.includes('did not complete successfully'), true);
});

test('times out and reports spawn failures', async () => {
  setSpawnImplementation((() => new MockChildProcess()) as unknown as Parameters<typeof setSpawnImplementation>[0]);
  await rejects(() => runTirion('test-prompt.txt', 30), /timed out after 30ms/);
  const child = new MockChildProcess();
  setSpawnImplementation((() => {
    setTimeout(() => child.emit('error', new Error('ENOENT')), 0);
    return child;
  }) as unknown as unknown as Parameters<typeof setSpawnImplementation>[0]);
  await rejects(() => runTirion('test-prompt.txt', 5000), /Failed to run tirion: ENOENT/);
});
