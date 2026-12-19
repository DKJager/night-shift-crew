import { test } from 'node:test';
import { equal, deepEqual, rejects } from 'node:assert';
import { 
  findPullRequest, 
  openPullRequest, 
  mergePullRequest,
  updatePullRequest,
  listCrewPullRequests,
  crewIssueKeysWithPullRequests,
  NothingToPublishError,
  setFetchImplementation 
} from '../src/github.js';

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

test('findPullRequest should return PR number when found', async () => {
  const mockPrs = [{
    number: 123,
    title: 'Test PR',
    state: 'open',
    head: { ref: 'test-branch' }
  }];
  
  const mockFetch = async (url: string, options: any) => {
    equal(url, 'https://api.github.com/repos/test-owner/test-repo/pulls?state=all&head=test-owner:test-branch');
    equal(options.headers['Authorization'], 'Bearer github-token');
    equal(options.headers['Accept'], 'application/vnd.github.v3+json');
    
    return {
      ok: true,
      json: async () => mockPrs
    };
  };
  
  setFetchImplementation(mockFetch as any);
  
  const pr = await findPullRequest('test-branch');
  equal(pr?.number, 123);
  equal(pr?.state, 'open');
});

test('findPullRequest returns an already merged pull request instead of reopening it', async () => {
  let calledUrl = '';
  setFetchImplementation((async (url: string) => {
    calledUrl = url;
    return { ok: true, json: async () => [{ number: 321, title: 'Merged', state: 'closed', merged_at: '2026-01-01T00:00:00Z', head: { ref: 'test-branch' } }] };
  }) as Parameters<typeof setFetchImplementation>[0]);
  const pr = await findPullRequest('test-branch');
  equal(pr?.number, 321);
  equal(pr?.merged_at, '2026-01-01T00:00:00Z');
  equal(calledUrl.includes('state=all'), true);
});

test('findPullRequest should return null when not found', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => []
  });
  
  setFetchImplementation(mockFetch as any);
  
  const prNumber = await findPullRequest('test-branch');
  equal(prNumber, null);
});

test('findPullRequest should throw error on API failure', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 401,
    statusText: 'Unauthorized'
  });
  
  setFetchImplementation(mockFetch as any);
  
  await rejects(
    () => findPullRequest('test-branch'),
    /GitHub API error: 401 Unauthorized/
  );
});

test('openPullRequest should create a new pull request', async () => {
  const mockPr = {
    number: 456,
    title: 'Fix issue',
    state: 'open',
    head: { ref: 'fix-branch' }
  };
  
  const mockFetch = async (url: string, options: any) => {
    equal(url, 'https://api.github.com/repos/test-owner/test-repo/pulls');
    equal(options.method, 'POST');
    equal(options.headers['Authorization'], 'Bearer github-token');
    
    const body = JSON.parse(options.body);
    equal(body.title, 'Fix issue');
    equal(body.head, 'fix-branch');
    equal(body.base, 'master');
    
    return {
      ok: true,
      json: async () => mockPr
    };
  };
  
  setFetchImplementation(mockFetch as any);
  
  const prNumber = await openPullRequest('fix-branch', 'Fix issue', 'This fixes the issue', 30000, 'master');
  equal(prNumber, '456');
});

test('nightly PRs target their requested base and updates use PATCH on the same PR', async () => {
  const requests: Array<{ url: string; options: { method: string; body: string } }> = [];
  setFetchImplementation((async (url: string, options: { method: string; body: string }) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ number: 44, title: 'Night', state: 'open', head: { ref: 'night/2026-04-02' } }) };
  }) as unknown as Parameters<typeof setFetchImplementation>[0]);
  equal(await openPullRequest('night/2026-04-02', 'Night', 'Human sign-off', 5000, 'main'), '44');
  await updatePullRequest('44', 'Night updated', 'Evidence updated', 5000);
  equal(JSON.parse(requests[0]!.options.body).base, 'main');
  equal(requests[1]!.url, 'https://api.github.com/repos/test-owner/test-repo/pulls/44');
  equal(requests[1]!.options.method, 'PATCH');
  equal(JSON.parse(requests[1]!.options.body).body, 'Evidence updated');
});

test('GitHub failures include the response message and every errors entry', async () => {
  setFetchImplementation((async () => new Response(JSON.stringify({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'No commits between master and crew/S1' }] }), { status: 422, statusText: 'Unprocessable Entity' })) as unknown as Parameters<typeof setFetchImplementation>[0]);
  await rejects(updatePullRequest('17', 'Title', 'Body'), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    equal(message.includes('422 Unprocessable Entity'), true);
    equal(message.includes('Validation Failed'), true);
    equal(message.includes('No commits between master and crew/S1'), true);
    return true;
  });
});

test('a 422 reuses the pull request with the exact head and base, including merged pull requests', async () => {
  const requests: string[] = [];
  setFetchImplementation((async (url: string, options: { method?: string }) => {
    requests.push(url);
    if (options.method === 'POST') return Response.json({ message: 'Validation Failed', errors: [{ message: 'A pull request already exists.' }] }, { status: 422, statusText: 'Unprocessable Entity' });
    return Response.json([{ number: 81, title: 'Merged fix', state: 'closed', merged_at: '2026-04-01T00:00:00Z', head: { ref: 'crew/S1' }, base: { ref: 'night/2026-04-02' } }]);
  }) as unknown as Parameters<typeof setFetchImplementation>[0]);
  equal(await openPullRequest('crew/S1', 'Fix', 'Body', 5000, 'night/2026-04-02'), '81');
  equal(requests[1]?.includes('state=all'), true);
  equal(requests[1]?.includes('head=test-owner:crew%2FS1'), true);
  equal(requests[1]?.includes('base=night%2F2026-04-02'), true);
});

test('a 422 with no matching pull request and no commits ahead reports nothing to publish', async () => {
  const requests: string[] = [];
  setFetchImplementation((async (url: string, options: { method?: string }) => {
    requests.push(url);
    if (options.method === 'POST') return Response.json({ message: 'Validation Failed', errors: [] }, { status: 422 });
    if (url.includes('/pulls?')) return Response.json([]);
    return Response.json({ status: 'identical', ahead_by: 0 });
  }) as unknown as Parameters<typeof setFetchImplementation>[0]);
  await rejects(openPullRequest('crew/S1', 'Fix', 'Body', 5000, 'master'), (error: unknown) => {
    equal(error instanceof NothingToPublishError, true);
    equal(String(error).includes('nothing to publish'), true);
    return true;
  });
  equal(requests.at(-1), 'https://api.github.com/repos/test-owner/test-repo/compare/master...crew%2FS1');
});

test('a 422 with commits ahead and no pull request preserves the detailed GitHub error', async () => {
  setFetchImplementation((async (url: string, options: { method?: string }) => {
    if (options.method === 'POST') return Response.json({ message: 'Validation Failed', errors: [{ message: 'Review the branch settings.' }] }, { status: 422 });
    if (url.includes('/pulls?')) return Response.json([]);
    return Response.json({ status: 'ahead', ahead_by: 1 });
  }) as unknown as Parameters<typeof setFetchImplementation>[0]);
  await rejects(openPullRequest('crew/S1', 'Fix', 'Body', 5000, 'master'), /Validation Failed.*Review the branch settings/);
});

test('crew pull-request listing includes all states and filters open and merged crew heads', async () => {
  const requests: string[] = [];
  setFetchImplementation((async (url: string) => {
    requests.push(url);
    return Response.json([
      { number: 1, title: 'Open', state: 'open', merged_at: null, head: { ref: 'crew/OPEN' } },
      { number: 2, title: 'Merged', state: 'closed', merged_at: '2026-04-01T00:00:00Z', head: { ref: 'crew/MERGED' } },
      { number: 3, title: 'Unmerged', state: 'closed', merged_at: null, head: { ref: 'crew/UNMERGED' } },
      { number: 4, title: 'Other', state: 'open', merged_at: null, head: { ref: 'feature/other' } },
    ]);
  }) as unknown as Parameters<typeof setFetchImplementation>[0]);
  const pullRequests = await listCrewPullRequests();
  deepEqual([...crewIssueKeysWithPullRequests(pullRequests)].sort(), ['MERGED', 'OPEN']);
  equal(requests.length, 1);
  equal(requests[0], 'https://api.github.com/repos/test-owner/test-repo/pulls?state=all&per_page=100&page=1');
});

test('mergePullRequest should merge an existing pull request', async () => {
  let calledUrl = '';
  let calledOptions: any = null;
  
  const mockFetch = async (url: string, options: any) => {
    calledUrl = url;
    calledOptions = options;
    
    equal(url, 'https://api.github.com/repos/test-owner/test-repo/pulls/123/merge');
    equal(options.method, 'PUT');
    equal(options.headers['Authorization'], 'Bearer github-token');
    
    const body = JSON.parse(options.body);
    equal(body.merge_method, 'squash');
    
    return {
      ok: true,
      json: async () => ({ merged: true })
    };
  };
  
  setFetchImplementation(mockFetch as any);
  
  await mergePullRequest('123');
  
  equal(calledUrl, 'https://api.github.com/repos/test-owner/test-repo/pulls/123/merge');
  deepEqual(calledOptions, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer github-token',
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      'User-Agent': 'Night-Shift-Crew'
    },
    body: JSON.stringify({ merge_method: 'squash' }),
    signal: calledOptions.signal // Can't easily test the timeout signal
  });
});