// Omega agents implementation
// Four agents with model ids from config, OpenAI-compatible endpoint

import { Config } from './config.js';

export interface Agent {
  name: string;
  roleId: string;
  modelId: string;
}

export function createScoutAgent(config: Config): Agent {
  return {
    name: 'scout',
    roleId: 'scout',
    modelId: config.omegaModelEndpoint,
  };
}

export function createFixerAgent(config: Config): Agent {
  return {
    name: 'fixer',
    roleId: 'fixer',
    modelId: config.omegaModelEndpoint,
  };
}

export function createReviewerAgent(config: Config): Agent {
  return {
    name: 'reviewer',
    roleId: 'reviewer',
    modelId: config.omegaModelEndpoint,
  };
}

export function createReporterAgent(config: Config): Agent {
  return {
    name: 'reporter',
    roleId: 'reporter',
    modelId: config.omegaModelEndpoint,
  };
}