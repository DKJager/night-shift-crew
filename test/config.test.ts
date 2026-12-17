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
  OMEGA_API_KEY: 'omega-key',
  OMEGA_MODEL_ENDPOINT: 'https://api.openai.com/v1',
  TIRION_ACCESS_TOKEN: 'tirion-token',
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
    equal(config.omegaApiKey, 'omega-key');
    equal(config.omegaModelEndpoint, 'https://api.openai.com/v1');
    equal(config.scoutModel, 'openai/gpt-4o-mini');
    equal(config.reviewerModel, 'anthropic/claude-sonnet-4-5');
    equal(config.reviewerModelMaker, 'anthropic');
    equal(config.tirionAccessToken, 'tirion-token');
    equal(config.maxHours, 8);
    equal(config.maxFilesPerChange, 10);
    equal(config.maxLinesPerChange, 100);
  } finally {
    // Restore original env
    process.env = originalEnv;
  }
});

test('loadConfig should throw error for missing vars', () => {
  // Set incomplete environment
  process.env = { ...originalEnv };
  
  throws(() => {
    loadConfig();
  }, /Invalid configuration/);
});