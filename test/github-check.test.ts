import { deepEqual, equal } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { formatGitHubCheck, runGitHubCheck } from '../src/github-check.js';
import type { GitHubConfig } from '../src/github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

function response(body: unknown): Response {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}

test('github-check mints once and exposes only the four public summary fields', async () => {
  const secret = 'github-check-installation-secret';
  const config: GitHubConfig = {
    githubOwner: 'owner', githubRepo: 'repository', githubToken: undefined,
    githubAppId: '12345', githubAppInstallationId: '67890', githubAppKeyFile: '/test-only/app.pem',
  };
  let minted = 0;
  const apiAuthorizations: Array<string | null> = [];
  const fetchDouble = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/app/installations/67890/access_tokens')) {
      minted += 1;
      equal(init?.method, 'POST');
      equal(new Headers(init?.headers).get('Authorization')?.startsWith('Bearer '), true);
      return response({ token: secret, expires_at: '2026-04-03T01:00:00.000Z' });
    }
    apiAuthorizations.push(new Headers(init?.headers).get('Authorization'));
    if (url.endsWith('/pulls?state=open&per_page=100')) return response([{ number: 1 }, { number: 2 }]);
    equal(url, 'https://api.github.com/repos/owner/repository');
    return response({ full_name: 'owner/repository', default_branch: 'master' });
  }) as typeof fetch;
  const summary = await runGitHubCheck({
    loadConfig: () => config,
    fetch: fetchDouble,
    now: () => new Date('2026-04-03T00:00:00.000Z'),
    readKeyFile: async () => pem,
  });
  equal(minted, 1);
  deepEqual(apiAuthorizations, [`Bearer ${secret}`, `Bearer ${secret}`]);
  deepEqual(summary, {
    fullName: 'owner/repository', defaultBranch: 'master', openPullRequestCount: 2,
    expiresAt: '2026-04-03T01:00:00.000Z',
  });
  const output = formatGitHubCheck(summary);
  equal(output, [
    'Repository: owner/repository',
    'Default branch: master',
    'Open pull requests: 2',
    'Token expires at: 2026-04-03T01:00:00.000Z',
  ].join('\n'));
  equal(output.includes(secret), false);
  equal(JSON.stringify(summary).includes(secret), false);
  equal(JSON.stringify(summary).includes(pem), false);
});
