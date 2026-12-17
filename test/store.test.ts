import { test } from 'node:test';
import { equal, deepEqual, ok } from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import { writeJsonFile, readJsonFile, appendJsonlLine, readJsonlFile, initStore } from '../src/store.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const testDir = path.join(__dirname, 'temp_test');

test('writeJsonFile and readJsonFile should work correctly', async () => {
  const testFilePath = path.join(testDir, 'test.json');
  const testData = { name: 'test', value: 42 };
  
  try {
    await writeJsonFile(testFilePath, testData);
    const readData = await readJsonFile<typeof testData>(testFilePath);
    
    deepEqual(readData, testData);
  } finally {
    // Clean up
    try {
      await fs.unlink(testFilePath);
    } catch {}
  }
});

test('appendJsonlLine and readJsonlFile should work correctly', async () => {
  const testFilePath = path.join(testDir, 'test.jsonl');
  const testData = [
    { id: 1, message: 'first' },
    { id: 2, message: 'second' },
    { id: 3, message: 'third' }
  ];
  
  try {
    // Append lines
    for (const data of testData) {
      await appendJsonlLine(testFilePath, data);
    }
    
    // Read lines
    const readData = await readJsonlFile<typeof testData[0]>(testFilePath);
    
    equal(readData.length, 3);
    deepEqual(readData, testData);
  } finally {
    // Clean up
    try {
      await fs.unlink(testFilePath);
    } catch {}
  }
});

test('readJsonlFile should return empty array for non-existent file', async () => {
  const testFilePath = path.join(testDir, 'nonexistent.jsonl');
  
  const data = await readJsonlFile<any>(testFilePath);
  deepEqual(data, []);
});

test('initStore should create runs directory', async () => {
  const runsDir = path.join(process.cwd(), 'runs');
  
  try {
    // Remove runs dir if it exists
    try {
      await fs.rm(runsDir, { recursive: true });
    } catch {}
    
    await initStore();
    
    // Check that runs dir exists
    const stats = await fs.stat(runsDir);
    ok(stats.isDirectory());
  } finally {
    // Clean up
    try {
      await fs.rm(runsDir, { recursive: true });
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