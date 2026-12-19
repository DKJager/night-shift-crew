import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Config } from './config.js';
import { githubFailureMessage } from './github.js';

export type GitHubAuthConfig = Pick<
  Config,
  'githubToken' | 'githubAppId' | 'githubAppInstallationId' | 'githubAppKeyFile' | 'githubApiUrl'
>;

export interface InstallationToken {
  token: string;
  expiresAt: string;
}

export interface GitHubTokenProvider {
  token(): Promise<string>;
  installationToken?(): Promise<InstallationToken>;
  readonly appAuthentication: boolean;
}

export interface GitHubAuthOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  readKeyFile?: (file: string) => Promise<string>;
  signJwt?: (appId: string, privateKey: string, now: Date) => string;
}

const REFRESH_BEFORE_EXPIRY_MS = 5 * 60 * 1000;
const DEFAULT_API_URL = 'https://api.github.com';
const tokenProviders = new Map<string, GitHubTokenProvider>();
const sharedTokenOptions: { current: GitHubAuthOptions } = { current: {} };

export function setGitHubTokenProviderOptions(options: GitHubAuthOptions): void {
  sharedTokenOptions.current = options;
}

function base64UrlJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function createGitHubAppJwt(appId: string, privateKey: string | Buffer, now: Date = new Date()): string {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlJson({ iat: issuedAt - 60, exp: issuedAt + 9 * 60, iss: appId });
  const unsigned = `${header}.${claims}`;
  const signature = createSign('RSA-SHA256').update(unsigned).end().sign(privateKey, 'base64url');
  return `${unsigned}.${signature}`;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`GitHub token response has no valid ${field}.`);
  return value;
}

function validExpiry(value: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error('GitHub token response has an invalid expires_at.');
  return value;
}

export function createGitHubTokenProvider(config: GitHubAuthConfig, options: GitHubAuthOptions = {}): GitHubTokenProvider {
  if (config.githubToken !== undefined) return { token: async () => config.githubToken as string, appAuthentication: false };
  if (config.githubAppId === undefined) throw new Error('GitHub authentication is not configured.');
  if (config.githubAppInstallationId === undefined || config.githubAppKeyFile === undefined) {
    throw new Error('GitHub App authentication requires an app ID, installation ID, and key file.');
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const readKeyFile = options.readKeyFile ?? (async (file: string) => readFile(file, 'utf8'));
  let cached: InstallationToken | undefined;
  let pending: Promise<InstallationToken> | undefined;

  const mint = async (): Promise<InstallationToken> => {
    // Only the PEM contents are read; neither the key nor its path enters a token or log.
    const privateKey = await readKeyFile(config.githubAppKeyFile as string);
    const assertion = (options.signJwt ?? createGitHubAppJwt)(config.githubAppId as string, privateKey, now());
    const apiUrl = config.githubApiUrl ?? DEFAULT_API_URL;
    let response: Response;
    try {
      response = await fetchImpl(`${apiUrl}/app/installations/${encodeURIComponent(config.githubAppInstallationId as string)}/access_tokens`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${assertion}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Night-Shift-Crew',
        },
        body: '{}',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(`GitHub App token request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new Error(`GitHub App token request failed: ${await githubFailureMessage(response)}`);
    let body: unknown;
    try { body = await response.json(); } catch { throw new Error('GitHub App token response was not JSON.'); }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('GitHub App token response was not an object.');
    const result = body as Record<string, unknown>;
    return { token: requiredString(result.token, 'token'), expiresAt: validExpiry(requiredString(result.expires_at, 'expires_at')) };
  };

  const current = async (): Promise<InstallationToken> => {
    if (cached !== undefined && now().getTime() < Date.parse(cached.expiresAt) - REFRESH_BEFORE_EXPIRY_MS) return cached;
    pending ??= mint().then(
      (value) => { cached = value; return value; },
    ).finally(() => { pending = undefined; });
    return pending;
  };
  return {
    appAuthentication: true,
    installationToken: current,
    token: async () => (await current()).token,
  };
}

export function sharedGitHubTokenProvider(config: GitHubAuthConfig): GitHubTokenProvider {
  const key = JSON.stringify([
    config.githubToken ?? null, config.githubAppId ?? null, config.githubAppInstallationId ?? null,
    config.githubAppKeyFile ?? null, config.githubApiUrl ?? DEFAULT_API_URL,
  ]);
  const existing = tokenProviders.get(key);
  if (existing !== undefined) return existing;
  const provider = createGitHubTokenProvider(config, sharedTokenOptions.current);
  tokenProviders.set(key, provider);
  return provider;
}

