// SonarQube Cloud Web API client
// Implementation will handle open issues (/api/issues/search) and PR gate (/api/qualitygates/project_status)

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

export async function searchIssues(projectKey: string): Promise<SonarIssue[]> {
  // TODO: Implement actual SonarQube API call
  throw new Error('Not implemented');
}

export async function getQualityGateStatus(pullRequestId: string): Promise<boolean> {
  // TODO: Implement actual SonarQube API call
  throw new Error('Not implemented');
}