import { test } from 'node:test';
import { equal, deepEqual, throws, ok } from 'node:assert';
import { loadConfig, type ReviewerExamConfig } from '../src/config.js';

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

test('SONAR_TOKEN is optional and blank means anonymous access', () => {
  process.env = { ...originalEnv, ...mockEnv };
  try {
    delete process.env.SONAR_TOKEN;
    equal(loadConfig().sonarToken, '');
    process.env.SONAR_TOKEN = '   ';
    equal(loadConfig().sonarToken, '');
    process.env.SONAR_TOKEN = 'configured-token';
    equal(loadConfig().sonarToken, 'configured-token');
  } finally {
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

test('the reviewer exam loads only its model configuration without Sonar or GitHub credentials', () => {
  const expected: ReviewerExamConfig = {
    omegaApiKey: 'model-key',
    omegaModelEndpoint: 'https://models.example.test/v1',
    reviewerModel: 'reviewer-model',
    fixerModelMaker: 'OpenAI',
    reviewerModelMaker: 'Anthropic',
  };
  const original = process.env;
  process.env = {
    OMEGA_API_KEY: expected.omegaApiKey,
    OMEGA_MODEL_ENDPOINT: expected.omegaModelEndpoint,
    REVIEWER_MODEL: expected.reviewerModel,
    FIXER_MODEL_MAKER: expected.fixerModelMaker,
    REVIEWER_MODEL_MAKER: expected.reviewerModelMaker,
  };
  try {
    deepEqual(loadConfig('reviewer-exam'), expected);
    delete process.env.REVIEWER_MODEL;
    throws(() => loadConfig('reviewer-exam'), (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes('REVIEWER_MODEL is required') && !message.includes('SONAR_TOKEN') && !message.includes('GITHUB_TOKEN');
    });
    process.env = { ...process.env, REVIEWER_MODEL: 'reviewer-model', REVIEWER_MODEL_MAKER: 'openai' };
    throws(() => loadConfig('reviewer-exam'), /must be different/);
  } finally {
    process.env = original;
  }
});

test('GitHub App settings replace GITHUB_TOKEN only when all three are present', () => {
  process.env = { ...originalEnv, ...mockEnv };
  delete process.env.GITHUB_TOKEN;
  throws(() => loadConfig(), /GITHUB_APP_ID is required when GITHUB_TOKEN is not set/);
  const app = { GITHUB_APP_ID: '12345', GITHUB_APP_INSTALLATION_ID: '67890', GITHUB_APP_KEY_FILE: '/keys/app.pem' };
  for (const name of Object.keys(app)) {
    process.env = { ...originalEnv, ...mockEnv, ...app };
    delete process.env.GITHUB_TOKEN;
    delete process.env[name];
    throws(() => loadConfig(), new RegExp(`${name} is required when GITHUB_TOKEN is not set`));
  }
  process.env = { ...originalEnv, ...mockEnv, ...app };
  delete process.env.GITHUB_TOKEN;
  const config = loadConfig();
  equal(config.githubToken, undefined);
  deepEqual([config.githubAppId, config.githubAppInstallationId, config.githubAppKeyFile], ['12345', '67890', '/keys/app.pem']);
  process.env = { SONAR_HOST: 'https://ignored.example.test', ...app, GITHUB_OWNER: 'owner', GITHUB_REPO: 'repo' };
  const check = loadConfig('github-check');
  equal(check.githubAppKeyFile, '/keys/app.pem');
  equal('baseBranch' in check, false);
  equal('sonarHost' in check, false);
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