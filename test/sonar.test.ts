import { test } from 'node:test';
import { deepEqual, equal, rejects } from 'node:assert';
import { searchIssues, getQualityGateStatus, setFetchImplementation } from '../src/sonar.js';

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

test('searchIssues should fetch issues from SonarQube API', async () => {
  // Mock fetch implementation
  const mockIssues = [
    {
      key: 'issue1',
      component: 'com.example:example',
      project: 'com.example:example',
      rule: 'rule1',
      status: 'OPEN',
      message: 'Test issue',
      line: 10,
      hash: 'hash1',
      creationDate: '2023-01-01',
      updateDate: '2023-01-01'
    }
  ];
  
  const mockFetch = async (url: string, options: any) => {
    equal(url, 'https://sonarqube.example.com/api/issues/search?componentKeys=test-project&statuses=OPEN');
    equal(options.headers['Authorization'], 'Bearer test-token');
    return {
      ok: true,
      json: async () => ({ issues: mockIssues })
    };
  };
  
  setFetchImplementation(mockFetch as any);
  
  const issues = await searchIssues('test-project');
  deepEqual(issues, mockIssues);
});

test('searchIssues should throw error on API failure', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 500,
    statusText: 'Internal Server Error'
  });
  
  setFetchImplementation(mockFetch as any);
  
  await rejects(
    () => searchIssues('test-project'),
    /SonarQube API error: 500 Internal Server Error/
  );
});

test('getQualityGateStatus should return true when status is OK', async () => {
  const mockFetch = async (url: string, options: any) => {
    equal(url, 'https://sonarqube.example.com/api/qualitygates/project_status?projectKey=test-project&pullRequest=123');
    equal(options.headers['Authorization'], 'Bearer test-token');
    return {
      ok: true,
      json: async () => ({ projectStatus: { status: 'OK' } })
    };
  };
  
  setFetchImplementation(mockFetch as any);
  
  const status = await getQualityGateStatus('test-project', '123');
  equal(status, true);
});

test('getQualityGateStatus should return false when status is not OK', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ projectStatus: { status: 'ERROR' } })
  });
  
  setFetchImplementation(mockFetch as any);
  
  const status = await getQualityGateStatus('test-project', '123');
  equal(status, false);
});

test('getQualityGateStatus should throw error on API failure', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 401,
    statusText: 'Unauthorized'
  });
  
  setFetchImplementation(mockFetch as any);
  
  await rejects(
    () => getQualityGateStatus('test-project', '123'),
    /SonarQube API error: 401 Unauthorized/
  );
});