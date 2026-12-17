import { z } from 'zod';

// Define the configuration schema
const ConfigSchema = z.object({
  // SonarQube settings
  sonarHost: z.string().url(),
  sonarToken: z.string().min(1),

  // GitHub settings
  githubToken: z.string().min(1),
  githubOwner: z.string().min(1),
  githubRepo: z.string().min(1),

  // Omega settings
  omegaApiKey: z.string().min(1),
  omegaModelEndpoint: z.string().url(),
  scoutModel: z.string().min(1),
  fixerModel: z.string().min(1),
  reviewerModel: z.string().min(1),
  reporterModel: z.string().min(1),
  fixerModelMaker: z.string().min(1),
  reviewerModelMaker: z.string().min(1),

  // Tirion settings
  tirionAccessToken: z.string().min(1),

  // Limits
  maxHours: z.number().int().positive(),
  maxFilesPerChange: z.number().int().positive(),
  maxLinesPerChange: z.number().int().positive(),
});

// Type inference from schema
export type Config = z.infer<typeof ConfigSchema>;

// Function to load and validate configuration from environment variables
export function loadConfig(): Config {
  const config = {
    // SonarQube settings
    sonarHost: process.env.SONAR_HOST,
    sonarToken: process.env.SONAR_TOKEN,

    // GitHub settings
    githubToken: process.env.GITHUB_TOKEN,
    githubOwner: process.env.GITHUB_OWNER,
    githubRepo: process.env.GITHUB_REPO,

    // Omega settings
    omegaApiKey: process.env.OMEGA_API_KEY,
    omegaModelEndpoint: process.env.OMEGA_MODEL_ENDPOINT,
    scoutModel: process.env.SCOUT_MODEL || 'openai/gpt-4o-mini',
    fixerModel: process.env.FIXER_MODEL || 'openai/gpt-4o-mini',
    reviewerModel: process.env.REVIEWER_MODEL || 'anthropic/claude-sonnet-4-5',
    reporterModel: process.env.REPORTER_MODEL || 'openai/gpt-4o-mini',
    fixerModelMaker: process.env.FIXER_MODEL_MAKER || 'openai',
    reviewerModelMaker: process.env.REVIEWER_MODEL_MAKER || 'anthropic',

    // Tirion settings
    tirionAccessToken: process.env.TIRION_ACCESS_TOKEN,

    // Limits
    maxHours: parseInt(process.env.MAX_HOURS || '8', 10),
    maxFilesPerChange: parseInt(process.env.MAX_FILES_PER_CHANGE || '10', 10),
    maxLinesPerChange: parseInt(process.env.MAX_LINES_PER_CHANGE || '100', 10),
  };

  // Validate the configuration
  const result = ConfigSchema.safeParse(config);

  if (!result.success) {
    const errors = result.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
    throw new Error(`Invalid configuration: ${errors}`);
  }

  return result.data;
}