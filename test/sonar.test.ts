import { test } from 'node:test';
import { deepEqual, equal, rejects } from 'node:assert';
import { searchIssues, getQualityGateStatus, getQualityGateDetails, setFetchImplementation } from '../src/sonar.js';

// Store original env
const originalEnv = process.env;

// Set up environment variables before running tests
process.env.SONAR_HOST = 'https://sonarqube.example.com';
process.env.SONAR_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'github-token';
process.env.GITHUB_OWNER = 'test-owner';
process.env.GITHUB_REPO = 'test-repo';
process.env.BASE_BRANCH = 'master';
process.env.OMEGA_API_KEY = 'omega-key';
process.env.OMEGA_MODEL_ENDPOINT = 'https://api.openai.com/v1';
process.env.MAX_HOURS = '8';
process.env.MAX_FILES_PER_CHANGE = '10';
process.env.MAX_LINES_PER_CHANGE = '100';
process.env.SCOUT_MODEL = 'scout-model';
process.env.FIXER_MODEL = 'fixer-model';
process.env.REVIEWER_MODEL = 'reviewer-model';
process.env.REPORTER_MODEL = 'reporter-model';
process.env.FIXER_MODEL_MAKER = 'Maker A';
process.env.REVIEWER_MODEL_MAKER = 'Maker B';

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
    equal(url, 'https://sonarqube.example.com/api/issues/search?componentKeys=test-project&statuses=OPEN%2CCONFIRMED&ps=500&p=1');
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

test('an empty Sonar token sends no Authorization header', async () => {
  delete process.env.SONAR_TOKEN;
  try {
    setFetchImplementation((async (_url: string, options: { headers: Record<string, string> }) => {
      equal('Authorization' in options.headers, false);
      equal(options.headers['Content-Type'], 'application/json');
      return { ok: true, json: async () => ({ issues: [] }) };
    }) as unknown as Parameters<typeof setFetchImplementation>[0]);
    deepEqual(await searchIssues('test-project'), []);
    await getQualityGateDetails('test-project', '123', 30_000, { sonarHost: 'https://sonarqube.example.com', sonarToken: '' });
  } finally {
    process.env.SONAR_TOKEN = 'test-token';
  }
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
  equal(status, 'OK');
});

test('searchIssues retries a 5xx once and pages through all results', async () => {
  const calls: string[] = [];
  const mockIssue = { key: 'issue', component: 'p:f', project: 'p', rule: 'r', status: 'OPEN', message: 'm', line: 1, hash: 'h', creationDate: '', updateDate: '' };
  setFetchImplementation((async (url: string) => {
    calls.push(url);
    if (calls.length === 1) return { ok: false, status: 503, statusText: 'Unavailable' };
    const page = new URL(url).searchParams.get('p');
    return { ok: true, json: async () => ({ issues: Array.from({ length: page === '1' ? 500 : 2 }, (_, i) => ({ ...mockIssue, key: `${page}-${i}` })) }) };
  }) as unknown as unknown as Parameters<typeof setFetchImplementation>[0]);
  const issues = await searchIssues('test-project');
  equal(issues.length, 502);
  equal(calls.length, 3);
  equal(new URL(calls[2]!).searchParams.get('p'), '2');
  equal(new URL(calls[2]!).searchParams.get('ps'), '500');
});

test('network errors retry once and requests have a timeout signal', async () => {
  let calls = 0;
  setFetchImplementation((async (_url: string, options: { signal: AbortSignal }) => {
    equal(options.signal instanceof AbortSignal, true);
    if (++calls === 1) throw new Error('network disconnected');
    return { ok: true, json: async () => ({ issues: [] }) };
  }) as unknown as unknown as Parameters<typeof setFetchImplementation>[0]);
  deepEqual(await searchIssues('test-project'), []);
  equal(calls, 2);
});

test('getQualityGateStatus should return false when status is not OK', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ projectStatus: { status: 'ERROR' } })
  });
  
  setFetchImplementation(mockFetch as any);
  
  const status = await getQualityGateStatus('test-project', '123');
  equal(status, 'ERROR');
});

test('missing and NONE gates are NOT_READY, not ERROR', async () => {
  setFetchImplementation((async () => ({ ok: true, json: async () => ({ projectStatus: { status: 'NONE' } }) })) as unknown as Parameters<typeof setFetchImplementation>[0]);
  equal(await getQualityGateStatus('test-project', '123'), 'NOT_READY');
  setFetchImplementation((async () => ({ ok: true, json: async () => ({}) })) as unknown as Parameters<typeof setFetchImplementation>[0]);
  equal(await getQualityGateStatus('test-project', '123'), 'NOT_READY');
  setFetchImplementation((async () => ({ ok: false, status: 404, statusText: 'Not Found' })) as unknown as Parameters<typeof setFetchImplementation>[0]);
  equal(await getQualityGateStatus('test-project', '123'), 'NOT_READY');
});

test('gate details expose every condition and a real observation timestamp', async () => {
  setFetchImplementation((async () => ({ ok: true, json: async () => ({ projectStatus: { status: 'OK', conditions: [{ metricKey: 'new_coverage', status: 'OK', comparator: 'LT', errorThreshold: '80', actualValue: '95' }] } }) })) as unknown as Parameters<typeof setFetchImplementation>[0]);
  const gate = await getQualityGateDetails('test-project', '44');
  equal(gate.status, 'OK');
  deepEqual(gate.conditions, [{ metricKey: 'new_coverage', status: 'OK', comparator: 'LT', errorThreshold: '80', actualValue: '95' }]);
  equal(Number.isFinite(Date.parse(gate.readAt)), true);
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