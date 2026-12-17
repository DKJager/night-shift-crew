import { test } from 'node:test';
import { equal, deepEqual, rejects } from 'node:assert';
import { runTirion, setSpawnImplementation } from '../src/tirion.js';
import { EventEmitter } from 'events';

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

// Mock child process class
class MockChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  
  kill() {
    this.emit('close', 1);
  }
}

test('runTirion should execute tirion command and parse result', async () => {
  let spawnedProcess: any = null;
  let spawnCalledWith: any = null;
  
  const mockSpawn = (command: string, args: string[], options: any) => {
    spawnCalledWith = { command, args, options };
    
    equal(command, 'tirion');
    deepEqual(args, ['--prompt', '@test-prompt.txt', '--format', 'jsonl', '--access', 'workspace']);
    
    spawnedProcess = new MockChildProcess();
    
    // Simulate command completion after a short delay
    setTimeout(() => {
      spawnedProcess.stdout.emit('data', '{"sessionId":"test-session","summary":"Test summary"}\n');
      spawnedProcess.emit('close', 0);
    }, 10);
    
    return spawnedProcess;
  };
  
  setSpawnImplementation(mockSpawn as any);
  
  const result = await runTirion('test-prompt.txt', 5000);
  
  deepEqual(spawnCalledWith.options.env, {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    TIRION_ACCESS_TOKEN: process.env.TIRION_ACCESS_TOKEN || ''
  });
  
  equal(result.sessionId, 'test-session');
  equal(result.summary, 'Test summary');
  equal(result.exitCode, 0);
});

test('runTirion should handle command failure', async () => {
  const mockSpawn = () => {
    const process = new MockChildProcess();
    
    setTimeout(() => {
      process.emit('close', 1);
    }, 10);
    
    return process;
  };
  
  setSpawnImplementation(mockSpawn as any);
  
  const result = await runTirion('test-prompt.txt', 5000);
  equal(result.exitCode, 1);
});

test('runTirion should handle JSON parsing errors', async () => {
  const mockSpawn = () => {
    const process = new MockChildProcess();
    
    setTimeout(() => {
      process.stdout.emit('data', 'invalid json\n');
      process.emit('close', 0);
    }, 10);
    
    return process;
  };
  
  setSpawnImplementation(mockSpawn as any);
  
  const result = await runTirion('test-prompt.txt', 5000);
  equal(result.exitCode, 0);
  equal(result.sessionId, '');
});

test('runTirion should timeout on long running command', async () => {
  const mockSpawn = () => {
    const process = new MockChildProcess();
    
    // Override kill method to verify it was called
    let killCalled = false;
    process.kill = () => {
      killCalled = true;
    };
    
    // Don't emit any events to simulate hanging process
    return process;
  };
  
  setSpawnImplementation(mockSpawn as any);
  
  await rejects(
    () => runTirion('test-prompt.txt', 100), // Short timeout for testing
    /Tirion command timed out after 100ms/
  );
});

test('runTirion should handle spawn errors', async () => {
  const mockSpawn = () => {
    const process = new MockChildProcess();
    
    setTimeout(() => {
      process.emit('error', new Error('ENOENT'));
    }, 10);
    
    return process;
  };
  
  setSpawnImplementation(mockSpawn as any);
  
  await rejects(
    () => runTirion('test-prompt.txt', 5000),
    /Failed to run tirion: ENOENT/
  );
});