export interface Config {
  sonarHost: string;
  sonarToken: string;
  githubToken: string;
  githubOwner: string;
  githubRepo: string;
  baseBranch: string;
  githubApiUrl?: string;
  omegaApiKey: string;
  omegaModelEndpoint: string;
  scoutModel: string;
  fixerModel: string;
  reviewerModel: string;
  reporterModel: string;
  fixerModelMaker: string;
  reviewerModelMaker: string;
  prepareCommand?: string;
  prepareTimeoutMs: number;
  maxHours: number;
  maxFilesPerChange: number;
  maxLinesPerChange: number;
}

export type ReviewerExamConfig = Pick<
  Config,
  'omegaApiKey' | 'omegaModelEndpoint' | 'reviewerModel' | 'fixerModelMaker' | 'reviewerModelMaker'
>;

function validateModelMakers(errors: string[], config: Pick<Config, 'fixerModelMaker' | 'reviewerModelMaker'>): void {
  if (config.fixerModelMaker.toLowerCase() === config.reviewerModelMaker.toLowerCase()) {
    errors.push('FIXER_MODEL_MAKER and REVIEWER_MODEL_MAKER must be different');
  }
}

function requiredString(errors: string[], name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value === '') errors.push(`${name} is required`);
  return value;
}

function requiredUrl(errors: string[], name: string): string {
  const value = requiredString(errors, name);
  if (value !== '') {
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') errors.push(`${name} must be an HTTP(S) URL`);
    } catch {
      errors.push(`${name} must be a valid URL`);
    }
  }
  return value;
}

function positiveInteger(errors: string[], name: string, fallback: number): number {
  const value = process.env[name] ?? String(fallback);
  if (!/^[1-9]\d*$/.test(value)) {
    errors.push(`${name} must be a positive integer`);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    errors.push(`${name} is too large`);
    return fallback;
  }
  return parsed;
}

export function loadConfig(mode?: 'shift'): Config;
export function loadConfig(mode: 'reviewer-exam'): ReviewerExamConfig;
export function loadConfig(mode: 'shift' | 'reviewer-exam' = 'shift'): Config | ReviewerExamConfig {
  const errors: string[] = [];
  if (mode === 'reviewer-exam') {
    const config: ReviewerExamConfig = {
      omegaApiKey: requiredString(errors, 'OMEGA_API_KEY'),
      omegaModelEndpoint: requiredUrl(errors, 'OMEGA_MODEL_ENDPOINT'),
      reviewerModel: requiredString(errors, 'REVIEWER_MODEL'),
      fixerModelMaker: requiredString(errors, 'FIXER_MODEL_MAKER'),
      reviewerModelMaker: requiredString(errors, 'REVIEWER_MODEL_MAKER'),
    };
    validateModelMakers(errors, config);
    if (errors.length > 0) throw new Error(`Invalid configuration: ${errors.join(', ')}`);
    return config;
  }
  const config: Config = {
    sonarHost: requiredUrl(errors, 'SONAR_HOST'),
    sonarToken: requiredString(errors, 'SONAR_TOKEN'),
    githubToken: requiredString(errors, 'GITHUB_TOKEN'),
    githubOwner: requiredString(errors, 'GITHUB_OWNER'),
    githubRepo: requiredString(errors, 'GITHUB_REPO'),
    baseBranch: requiredString(errors, 'BASE_BRANCH'),
    ...(process.env.GITHUB_API_URL === undefined ? {} : { githubApiUrl: requiredUrl(errors, 'GITHUB_API_URL') }),
    omegaApiKey: requiredString(errors, 'OMEGA_API_KEY'),
    omegaModelEndpoint: requiredUrl(errors, 'OMEGA_MODEL_ENDPOINT'),
    scoutModel: requiredString(errors, 'SCOUT_MODEL'),
    fixerModel: requiredString(errors, 'FIXER_MODEL'),
    reviewerModel: requiredString(errors, 'REVIEWER_MODEL'),
    reporterModel: requiredString(errors, 'REPORTER_MODEL'),
    fixerModelMaker: requiredString(errors, 'FIXER_MODEL_MAKER'),
    reviewerModelMaker: requiredString(errors, 'REVIEWER_MODEL_MAKER'),
    prepareTimeoutMs: positiveInteger(errors, 'PREPARE_TIMEOUT_MS', 300_000),
    maxHours: positiveInteger(errors, 'MAX_HOURS', 8),
    maxFilesPerChange: positiveInteger(errors, 'MAX_FILES_PER_CHANGE', 10),
    maxLinesPerChange: positiveInteger(errors, 'MAX_LINES_PER_CHANGE', 100),
  };
  const prepareCommand = process.env.PREPARE_COMMAND?.trim();
  if (prepareCommand) config.prepareCommand = prepareCommand;
  validateModelMakers(errors, config);
  if (errors.length > 0) throw new Error(`Invalid configuration: ${errors.join(', ')}`);
  return config;
}
