import { test } from 'node:test';
import { equal, deepEqual, throws, ok } from 'node:assert';
import { loadConfig } from '../src/config.js';

// Mock environment variables for testing
const mockEnv = {
  SONAR_HOST: 'https://sonarqube.example.com',
  SONAR_TOKEN: 'test-token',
  GITHUB_TOKEN: 'github-token',
  GITHUB_OWNER: 'test-owner',
  GITHUB_REPO: 'test-repo',
  BASE_BRANCH: 'master',
  OMEGA_API_KEY: 'omega-key',
  OMEGA_MODEL_ENDPOINT: 'https://api.openai.com/v1',
  SCOUT_MODEL: 'scout-model',
  FIXER_MODEL: 'fixer-model',
  REVIEWER_MODEL: 'reviewer-model',
  REPORTER_MODEL: 'reporter-model',
  FIXER_MODEL_MAKER: 'openai',
  REVIEWER_MODEL_MAKER: 'anthropic',
  MAX_HOURS: '8',
  MAX_FILES_PER_CHANGE: '10',
  MAX_LINES_PER_CHANGE: '100'
};

// Store original env
const originalEnv = process.env;

test('loadConfig should load and validate configuration', () => {
  // Set mock environment
  process.env = { ...originalEnv, ...mockEnv };
  
  try {
    const config = loadConfig();
    
    // Test that all values are correctly loaded
    equal(config.sonarHost, 'https://sonarqube.example.com');
    equal(config.sonarToken, 'test-token');
    equal(config.githubToken, 'github-token');
    equal(config.githubOwner, 'test-owner');
    equal(config.githubRepo, 'test-repo');
    equal(config.baseBranch, 'master');
    equal(config.omegaApiKey, 'omega-key');
    equal(config.omegaModelEndpoint, 'https://api.openai.com/v1');
    equal(config.scoutModel, 'scout-model');
    equal(config.reviewerModel, 'reviewer-model');
    equal(config.reviewerModelMaker, 'anthropic');
    equal(config.prepareTimeoutMs, 300000);
    equal('tirionAccessToken' in config, false);
    equal(config.maxHours, 8);
    equal(config.maxFilesPerChange, 10);
    equal(config.maxLinesPerChange, 100);
  } finally {
    // Restore original env
    process.env = originalEnv;
  }
});

test('loadConfig requires every model name and independent makers', () => {
  for (const name of ['SCOUT_MODEL', 'FIXER_MODEL', 'REVIEWER_MODEL', 'REPORTER_MODEL', 'FIXER_MODEL_MAKER', 'REVIEWER_MODEL_MAKER']) {
    process.env = { ...originalEnv, ...mockEnv };
    delete process.env[name];
    throws(() => loadConfig(), new RegExp(name));
  }
  process.env = { ...originalEnv, ...mockEnv, FIXER_MODEL_MAKER: 'Anthropic' };
  throws(() => loadConfig(), /must be different/);
  process.env = { ...originalEnv, ...mockEnv, PREPARE_COMMAND: 'npm ci', PREPARE_TIMEOUT_MS: '1234' };
  deepEqual([loadConfig().prepareCommand, loadConfig().prepareTimeoutMs], ['npm ci', 1234]);
  process.env = originalEnv;
});

test('BASE_BRANCH is required and preserved without a main fallback', () => {
  process.env = { ...originalEnv, ...mockEnv };
  delete process.env.BASE_BRANCH;
  throws(() => loadConfig(), /BASE_BRANCH is required/);
  process.env = { ...originalEnv, ...mockEnv, BASE_BRANCH: 'release/current' };
  equal(loadConfig().baseBranch, 'release/current');
  process.env = originalEnv;
});

test('loadConfig should throw error for missing vars', () => {
  // Set incomplete environment
  process.env = { ...originalEnv };
  
  throws(() => {
    loadConfig();
  }, /Invalid configuration/);
});