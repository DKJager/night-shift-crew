// SonarQube Cloud Web API client
import { loadConfig } from './config.js';

export interface SonarIssue {
  key: string;
  component: string;
  project: string;
  rule: string;
  status: string;
  message: string;
  line: number;
  hash: string;
  creationDate: string;
  updateDate: string;
}

// For testing - allow injection of fetch implementation
let fetchImpl: typeof fetch = globalThis.fetch;

export function setFetchImplementation(fetch: typeof globalThis.fetch): void {
  fetchImpl = fetch;
}

export async function searchIssues(projectKey: string): Promise<SonarIssue[]> {
  const { sonarHost, sonarToken } = loadConfig();
  const url = new URL('/api/issues/search', sonarHost);
  url.searchParams.set('componentKeys', projectKey);
  url.searchParams.set('statuses', 'OPEN');
  
  const response = await fetchImpl(url.toString(), {
    headers: {
      'Authorization': `Bearer ${sonarToken}`,
      'Content-Type': 'application/json'
    }
  });
  
  if (!response.ok) {
    throw new Error(`SonarQube API error: ${response.status} ${response.statusText}`);
  }
  
  const data = await response.json();
  return data.issues || [];
}

export async function getQualityGateStatus(projectKey: string, pullRequestId: string): Promise<boolean> {
  const { sonarHost, sonarToken } = loadConfig();
  const url = new URL('/api/qualitygates/project_status', sonarHost);
  url.searchParams.set('projectKey', projectKey);
  url.searchParams.set('pullRequest', pullRequestId);
  
  const response = await fetchImpl(url.toString(), {
    headers: {
      'Authorization': `Bearer ${sonarToken}`,
      'Content-Type': 'application/json'
    }
  });
  
  if (!response.ok) {
    throw new Error(`SonarQube API error: ${response.status} ${response.statusText}`);
  }
  
  const data = await response.json();
  return data.projectStatus?.status === 'OK' || false;
}