import {
  agent,
  chatCompletionsModel,
  jsonObjectOutput,
  type ModelProvider,
  type OmegaAgent,
} from '@future-agi/omega-core';
import type { Config } from './config.js';
import type { SonarIssue } from './sonar.js';

export interface IssueCandidate {
  issue: SonarIssue;
  file: string;
  safe: boolean;
  reason: string;
}

export interface NightJob {
  issueKey: string;
  file: string;
  instruction: string;
  rule?: string;
  message?: string;
}

export interface ScoutResult {
  jobs: NightJob[];
  rejected: Array<{ issueKey: string; reason: string }>;
}

export interface ReviewDecision {
  approved: boolean;
  reason: string;
}

export interface CrewAgents {
  scout: OmegaAgent;
  fixer: OmegaAgent;
  reviewer: OmegaAgent;
  reporter: OmegaAgent;
  providers: ModelProvider[];
  all: OmegaAgent[];
}

export type TirionTool = OmegaAgent['tools'][number];

// Code chooses safe candidates; the model only explains and orders this already-filtered list.
export function selectSafeJobs(issues: readonly SonarIssue[], limit = 20, excludedIssueKeys: Set<string> = new Set()): ScoutResult {
  const jobs: NightJob[] = [];
  const rejected: ScoutResult['rejected'] = [];
  for (const issue of [...issues].sort((a, b) => a.key.localeCompare(b.key))) {
    // Skip issues that have already been attempted
    if (excludedIssueKeys.has(issue.key)) {
      rejected.push({ issueKey: issue.key, reason: 'Already attempted in this run.' });
      continue;
    }
    
    const file = issue.component.includes(':') ? issue.component.split(':').slice(1).join(':') : issue.component;
    const safe = issue.status === 'OPEN' && file.length > 0 && !file.startsWith('/') && !file.includes('..') && !/[\r\n{}]/.test(file);
    if (!safe) {
      rejected.push({ issueKey: issue.key, reason: 'Not an open issue with one safe repository file.' });
      continue;
    }
    if (jobs.length < limit) {
      const line = issue.line > 0 ? `only the lines of this issue (line ${issue.line})` : 'only the lines of this issue';
      jobs.push({
        issueKey: issue.key, rule: issue.rule, message: issue.message, file,
        instruction: `Fix ${issue.rule}: ${issue.message}\nEdit only ${file}; edit ${line}. Do not search for or change the same pattern elsewhere. Do not edit tests or any other file.`,
      });
    }
  }
  return { jobs, rejected };
}

function model(config: Config, role: 'scout' | 'fixer' | 'reviewer' | 'reporter', id: string): ModelProvider {
  const name = config[`${role}Model`];
  return chatCompletionsModel({ id, model: name, baseUrl: config.omegaModelEndpoint, apiKey: config.omegaApiKey });
}

export function createScoutAgent(config: Config, provider?: ModelProvider): OmegaAgent {
  return agent({
    id: 'scout', name: 'Scout', model: provider?.id ?? 'crew-scout',
    instructions: 'Rank only the supplied safe SonarQube issues. Prefer small, single-file, tested fixes. Return their issue keys in priority order and one short reason each. Never claim to have changed code.',
    tools: [], memory: false, skills: [],
    output: jsonObjectOutput({ ranked: [{ issueKey: 'string', reason: 'string' }] }),
  });
}

export function createFixerAgent(config: Config, tirionTool: TirionTool, provider?: ModelProvider): OmegaAgent {
  return agent({
    id: 'fixer', name: 'Fixer', model: provider?.id ?? 'crew-fixer',
    instructions: 'Turn the supplied SonarQube issue into one precise Tirion task. Use the supplied issue file and the required crew/<issue key> branch. Call only the provided Tirion tool, which performs every code change. Do not edit files yourself and do not invent commands.',
    tools: [tirionTool], memory: false, skills: [],
  });
}

export function createReviewerAgent(
  config: Pick<Config, 'fixerModelMaker' | 'reviewerModelMaker'>, provider?: ModelProvider,
): OmegaAgent {
  if (config.fixerModelMaker.toLowerCase() === config.reviewerModelMaker.toLowerCase()) {
    throw new Error('Fixer and reviewer must use models from different makers.');
  }
  return agent({
    id: 'reviewer', name: 'Reviewer', model: provider?.id ?? 'crew-reviewer',
    instructions: `You are a ${config.reviewerModelMaker} reviewer, independent of the ${config.fixerModelMaker} fixer. Read the issue, actual diff and test result. Return approved true only for a correct, focused fix; otherwise return false with one specific reason. Never approve merely because tests passed. Answer with raw JSON only: {"approved":true|false,"reason":"one specific reason"}. Do not use Markdown fences or surrounding prose.`,
    tools: [], memory: false, skills: [],
    output: jsonObjectOutput({ approved: 'boolean', reason: 'string' }, {
      parse: (value) => {
        if (typeof value !== 'object' || value === null) throw new Error('Review must be an object.');
        const decision = value as Record<string, unknown>;
        if (typeof decision.approved !== 'boolean' || typeof decision.reason !== 'string' || decision.reason.trim() === '') {
          throw new Error('Review requires approved and a non-empty reason.');
        }
        return value;
      },
    }),
  });
}

export function createReporterAgent(config: Config, provider?: ModelProvider): OmegaAgent {
  return agent({
    id: 'reporter', name: 'Reporter', model: provider?.id ?? 'crew-reporter',
    instructions: 'Write a short morning report using only the supplied ledger facts. Put Needs you first, include failures honestly, and use a little dry humor. Never invent or estimate a number; code supplies every count.',
    tools: [], memory: false, skills: [],
  });
}

export function createCrewAgents(config: Config, tirionTool: TirionTool, providerFor?: (role: string, id: string) => ModelProvider | undefined): CrewAgents {
  const make = (role: 'scout' | 'fixer' | 'reviewer' | 'reporter') => providerFor?.(role, `crew-${role}`) ?? model(config, role, `crew-${role}`);
  const providers = { scout: make('scout'), fixer: make('fixer'), reviewer: make('reviewer'), reporter: make('reporter') };
  const scout = createScoutAgent(config, providers.scout);
  const fixer = createFixerAgent(config, tirionTool, providers.fixer);
  const reviewer = createReviewerAgent(config, providers.reviewer);
  const reporter = createReporterAgent(config, providers.reporter);
  return { scout, fixer, reviewer, reporter, providers: Object.values(providers), all: [scout, fixer, reviewer, reporter] };
}
