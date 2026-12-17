import { test } from 'node:test';
import { ok } from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import { tmpdir } from 'node:os';
import { logEvent, logHeartbeat, startHeartbeat, stopHeartbeat } from '../src/nightlog.js';
import { getLogPath } from '../src/store.js';

const testDir = path.join(process.cwd(), 'test', 'temp_test');

test('logEvent should write to log file', async () => {
  const testRunId = 'test-run-123';
  const testLogPath = getLogPath(testRunId);
  
  try {
    await logEvent(testRunId, 'TEST-123', 'test-step', 'success');
    
    // Check that log file was created
    const logContent = await fs.readFile(testLogPath, 'utf8');
    
    // Check that log content contains expected elements
    ok(logContent.includes('TEST-123'));
    ok(logContent.includes('test-step'));
    ok(logContent.includes('success'));
    ok(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/.test(logContent));
  } finally {
    // Clean up
    try {
      await fs.unlink(testLogPath);
      await fs.rmdir(path.dirname(testLogPath));
    } catch {}
  }
});

test('logHeartbeat should write heartbeat to log file', async () => {
  const testRunId = 'test-run-456';
  const testLogPath = getLogPath(testRunId);
  
  try {
    await logHeartbeat(testRunId);
    
    // Check that log file was created
    const logContent = await fs.readFile(testLogPath, 'utf8');
    
    // Check that log content contains heartbeat elements
    ok(logContent.includes('HEARTBEAT'));
    ok(logContent.includes('Still working'));
  } finally {
    // Clean up
    try {
      await fs.unlink(testLogPath);
      await fs.rmdir(path.dirname(testLogPath));
    } catch {}
  }
});

test('a custom runs directory receives the log and heartbeat', async () => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'nightlog-custom-'));
  const heartbeat = startHeartbeat('run', 0.001, directory);
  try {
    await logEvent('run', null, 'quality_budget', 'No new jobs', directory);
    await logHeartbeat('run', directory);
    const log = await fs.readFile(path.join(directory, 'run', 'night-shift.log'), 'utf8');
    ok(log.includes('quality_budget: No new jobs'));
    ok(log.includes('HEARTBEAT: Still working'));
  } finally {
    stopHeartbeat(heartbeat);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startStopHeartbeat should log heartbeats periodically', async () => {
  const testRunId = 'test-run-789';
  const testLogPath = getLogPath(testRunId);
  
  try {
    // Start heartbeat with very short interval for testing
    const intervalId = startHeartbeat(testRunId, 0.01); // 0.01 minutes = 0.6 seconds
    
    // Wait a bit for the heartbeat to trigger
    await new Promise(resolve => setTimeout(resolve, 1000));
    
    // Stop the heartbeat
    stopHeartbeat(intervalId);
    
    // Check that log file was created with heartbeat
    const logContent = await fs.readFile(testLogPath, 'utf8');
    
    ok(logContent.includes('HEARTBEAT'));
    ok(logContent.includes('Still working'));
  } finally {
    // Clean up
    try {
      await fs.unlink(testLogPath);
      await fs.rmdir(path.dirname(testLogPath));
    } catch {}
  }
});

// Create test directory before running tests
export async function setup() {
  await fs.mkdir(testDir, { recursive: true });
}

// Clean up test directory after running tests
export async function teardown() {
  try {
    await fs.rm(testDir, { recursive: true });
  } catch {}
}