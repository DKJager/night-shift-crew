// Morning report generation
// Generates markdown and self-contained HTML page reports

export interface MorningReportData {
  shiftTimes: string;
  hoursWorked: number;
  crashes: Array<{ time: string; location: string }>;
  jobs: {
    tried: number;
    merged: number;
    open: number;
    dropped: number;
  };
  issuesClosed: number;
  qualityGateStatus: string;
  tokensUsed: number;
  disagreements: Array<{ fixer: string; reviewer: string; issue: string }>;
  needsYou: Array<{ issue: string; reason: string }>;
}

export async function generateMarkdownReport(data: MorningReportData): Promise<string> {
  // TODO: Implement markdown report generation
  throw new Error('Not implemented');
}

export async function generateHtmlReport(data: MorningReportData): Promise<string> {
  // TODO: Implement HTML report generation
  throw new Error('Not implemented');
}