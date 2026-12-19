import { deepEqual, equal, ok, throws } from 'node:assert';
import { test } from 'node:test';
import { functionModel } from '@future-agi/omega-core/testing';
import type { Config } from '../src/config.js';
import type { SonarIssue } from '../src/sonar.js';
import {
  createCrewAgents, createFixerAgent, createReporterAgent, createReviewerAgent, createScoutAgent, selectSafeJobs,
} from '../src/agents.js';

const config: Config = {
  sonarHost: 'https://sonar.example.test', sonarToken: 'sonar-token', sonarProjectKey: 'owner_repo',
  githubToken: 'github-token', githubOwner: 'owner', githubRepo: 'repo', baseBranch: 'master',
  omegaApiKey: 'model-key', omegaModelEndpoint: 'https://models.example.test/v1',
  scoutModel: 'scout-model', fixerModel: 'fixer-model', reviewerModel: 'reviewer-model', reporterModel: 'reporter-model',
  fixerModelMaker: 'OpenAI', reviewerModelMaker: 'Anthropic', prepareTimeoutMs: 5000,
  maxHours: 8, maxFilesPerChange: 2, maxLinesPerChange: 30,
};
const provider = (id: string) => functionModel({ id, respond: () => 'unused' });
const tool = { name: 'run_tirion', description: 'Delegate code changes.', inputSchema: {}, execute: async () => ({}) };

function issue(key: string, component: string, status = 'OPEN'): SonarIssue {
  return { key, rule: 'typescript:S1', component, project: 'project', line: 7, message: 'Simplify this.', status, hash: 'hash', creationDate: '2026-01-01', updateDate: '2026-01-01' };
}

test('the four crew agents use configured model roles and only the fixer has the Tirion tool', () => {
  const crew = createCrewAgents(config, tool, (_role, id) => provider(id));
  deepEqual(crew.all.map((agent) => agent.spec.id), ['scout', 'fixer', 'reviewer', 'reporter']);
  deepEqual(crew.providers.map((candidate) => candidate.id), ['crew-scout', 'crew-fixer', 'crew-reviewer', 'crew-reporter']);
  deepEqual(crew.all.map((agent) => agent.spec.model), ['crew-scout', 'crew-fixer', 'crew-reviewer', 'crew-reporter']);
  deepEqual(crew.all.map((agent) => agent.tools.map((candidate) => candidate.name)), [[], ['run_tirion'], [], []]);
  for (const role of ['scout', 'fixer', 'reviewer', 'reporter'] as const) {
    equal(crew[role].spec.model, `crew-${role}`);
  }
});

test('individual factories preserve their roles and create the OpenAI-compatible providers by default', () => {
  equal(createScoutAgent(config).spec.model, 'crew-scout');
  equal(createFixerAgent(config, tool).spec.tools?.[0], 'run_tirion');
  equal(createReviewerAgent(config).spec.instructions.includes('independent'), true);
  equal(createReviewerAgent(config).spec.instructions.includes('raw JSON only'), true);
  equal(createReporterAgent(config).spec.instructions.includes('ledger'), true);
});

test('reviewer maker validation is independent of capitalization', () => {
  throws(() => createReviewerAgent({ ...config, reviewerModelMaker: 'openai' }), /different makers/);
  equal(createReviewerAgent({ ...config, reviewerModelMaker: 'Google' }).spec.id, 'reviewer');
});

test('scout selection is deterministic and rejects unsafe paths', () => {
  const selected = selectSafeJobs([
    issue('B2', 'project:src/b.ts'),
    issue('CLOSED', 'project:src/closed.ts', 'CLOSED'),
    issue('TRAVERSAL', 'project:../secrets.ts'),
    issue('A1', 'project:src/a.ts'),
  ], 2);
  deepEqual(selected.jobs.map((job) => job.issueKey), ['A1', 'B2']);
  equal(selected.jobs[0]?.instruction, 'Fix typescript:S1: Simplify this.\nEdit only src/a.ts; edit only the lines of this issue (line 7). Do not search for or change the same pattern elsewhere. Do not edit tests or any other file.');
  deepEqual(selected.rejected.map((entry) => entry.issueKey).sort(), ['CLOSED', 'TRAVERSAL']);
  equal(selectSafeJobs([issue('A1', 'project:src/a.ts'), issue('B2', 'project:src/b.ts')], 1).jobs.length, 1);
  ok(selectSafeJobs([issue('A1', 'project:src/a.ts')]).jobs[0]);
});
