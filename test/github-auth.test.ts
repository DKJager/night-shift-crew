import { deepEqual, equal, ok, rejects } from 'node:assert';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initialEvidence, saveEvidence, evidencePath } from '../src/evidence.js';
import { logEvent } from '../src/nightlog.js';
import { test } from 'node:test';
import { createGitHubAppJwt, createGitHubTokenProvider, setGitHubTokenProviderOptions, sharedGitHubTokenProvider } from '../src/github-auth.js';
import { findPullRequest, setFetchImplementation, type GitHubConfig } from '../src/github.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const config: GitHubConfig = {
  githubOwner: 'owner', githubRepo: 'repo', githubToken: undefined,
  githubAppId: '12345', githubAppInstallationId: '67890', githubAppKeyFile: '/test-only/app.pem',
};

function decoded(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, statusText: 'Fake', json: async () => body } as Response;
}

test('GitHub App JWT has RS256 claims and a signature verified by the generated test key', () => {
  const now = new Date('2026-04-03T00:00:00.000Z');
  const jwt = createGitHubAppJwt('12345', pem, now);
  const [header, claims, signature] = jwt.split('.');
  ok(header && claims && signature);
  deepEqual(decoded(header), { alg: 'RS256', typ: 'JWT' });
  const seconds = now.getTime() / 1000;
  deepEqual(decoded(claims), { iat: seconds - 60, exp: seconds + 540, iss: '12345' });
  equal(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')), true);
});

test('installation tokens refresh five minutes before expiry with a fake clock and share an in-flight mint', async () => {
  let milliseconds = Date.parse('2026-04-03T00:00:00.000Z');
  const now = () => new Date(milliseconds);
  const calls: Array<{ url: string; authorization: string }> = [];
  let minted = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), authorization: headers.get('Authorization') ?? '' });
    minted += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    return response({ token: `installation-${minted}`, expires_at: new Date(milliseconds + 3_600_000).toISOString() });
  }) as typeof fetch;
  const provider = createGitHubTokenProvider(config, { now, fetch: fetchImpl, readKeyFile: async () => pem });
  const concurrent = await Promise.all([provider.token(), provider.token()]);
  deepEqual(concurrent, ['installation-1', 'installation-1']);
  equal(calls.length, 1);
  equal(calls[0]?.url, 'https://api.github.com/app/installations/67890/access_tokens');
  const assertion = calls[0]?.authorization.replace('Bearer ', '') ?? '';
  equal(decoded(assertion.split('.')[1] ?? '').iss, '12345');
  equal(verify('RSA-SHA256', Buffer.from(assertion.split('.').slice(0, 2).join('.')), publicKey, Buffer.from(assertion.split('.')[2] ?? '', 'base64url')), true);

  milliseconds += 54 * 60 * 1000;
  equal(await provider.token(), 'installation-1', 'six minutes before expiry still uses the cache');
  milliseconds += 60 * 1000;
  equal(await provider.token(), 'installation-2', 'exactly five minutes before expiry refreshes');
  equal(calls.length, 2);
  deepEqual((await provider.installationToken?.())?.expiresAt, '2026-04-03T01:55:00.000Z');
});

test('GitHub API error text is redacted and tokens are absent from log and evidence artifacts', async (context) => {
  const secret = 'installation-secret-for-redaction-test';
  const specialConfig = { ...config, githubAppInstallationId: 'error-redaction' };
  setGitHubTokenProviderOptions({
    fetch: async () => response({ token: secret, expires_at: '2026-04-03T01:00:00Z' }),
    readKeyFile: async () => pem,
  });
  context.after(() => { setGitHubTokenProviderOptions({}); });
  setFetchImplementation((async () => { throw new Error(`cannot reach ${secret} or ${secret}`); }) as unknown as typeof fetch);
  const failure = await findPullRequest('crew/S123', 30_000, specialConfig).then(
    () => { throw new Error('Expected failure.'); },
    (error: unknown) => error instanceof Error ? error.message : String(error),
  );
  equal(failure.includes(secret), false);
  equal(failure, 'Failed to find pull request: cannot reach [redacted] or [redacted]');
  const directory = await mkdtemp(path.join(tmpdir(), 'github-auth-artifacts-'));
  try {
    await logEvent('run', 'S123', 'github', failure, directory);
    const evidence = initialEvidence({ issueKey: 'S123' }, 'master', 'reviewer', 'Reviewer Maker');
    evidence.reason = failure;
    await saveEvidence(path.join(directory, 'run'), evidence);
    const artifacts = await Promise.all([
      readFile(path.join(directory, 'run', 'night-shift.log'), 'utf8'),
      readFile(evidencePath(path.join(directory, 'run'), 'S123'), 'utf8'),
    ]);
    for (const artifact of artifacts) {
      equal(artifact.includes(secret), false);
      equal(artifact.includes(pem), false);
      equal(artifact.includes('[redacted]'), true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('shared cache serves separate config objects and refreshes the token used by the next API request', async (context) => {
  let now = Date.parse('2026-04-03T00:00:00.000Z');
  let minted = 0;
  const authorizations: string[] = [];
  const specialConfig = { ...config, githubAppInstallationId: 'shared-cache-test' };
  setGitHubTokenProviderOptions({
    now: () => new Date(now),
    readKeyFile: async () => pem,
    fetch: async () => response({ token: `cached-token-${++minted}`, expires_at: new Date(now + 3_600_000).toISOString() }),
  });
  context.after(() => { setGitHubTokenProviderOptions({}); });
  setFetchImplementation((async (_url: string, init: RequestInit) => {
    authorizations.push(new Headers(init.headers).get('Authorization') ?? '');
    return response([]);
  }) as unknown as typeof fetch);
  await findPullRequest('crew/S123', 30_000, specialConfig);
  await findPullRequest('crew/S123', 30_000, { ...specialConfig });
  equal(minted, 1);
  deepEqual(authorizations, ['Bearer cached-token-1', 'Bearer cached-token-1']);
  now += 55 * 60 * 1000;
  await findPullRequest('crew/S123', 30_000, { ...specialConfig });
  equal(minted, 2);
  equal(authorizations[2], 'Bearer cached-token-2');
});

test('personal-token cache entries do not cross between credentials', async () => {
  const first = { ...config, githubToken: 'first-personal-token' };
  const second = { ...config, githubToken: 'second-personal-token' };
  equal(await sharedGitHubTokenProvider(first).token(), 'first-personal-token');
  equal(await sharedGitHubTokenProvider(second).token(), 'second-personal-token');
  equal(sharedGitHubTokenProvider({ ...first }), sharedGitHubTokenProvider(first));
});

test('GitHub App token errors include the response message and every errors entry', async () => {
  const provider = createGitHubTokenProvider(config, {
    fetch: async () => response({ message: 'Validation Failed', errors: [{ message: 'Installation access denied.' }] }, 422),
    readKeyFile: async () => pem,
  });
  await rejects(provider.token(), /422 Fake.*Validation Failed.*Installation access denied/);
});

test('token responses must contain a token and a real expiry', async () => {
  for (const body of [{ expires_at: '2026-04-03T01:00:00Z' }, { token: 'secret' }, { token: 'secret', expires_at: 'not-a-date' }]) {
    await rejects(createGitHubTokenProvider(config, { fetch: async () => response(body), readKeyFile: async () => pem }).token(), /GitHub token response/);
  }
});
