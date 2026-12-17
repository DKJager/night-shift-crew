#!/usr/bin/env node

// CLI entry point
// Implements commands: start, resume, report, status

import { loadConfig } from './config.js';

async function startCommand(): Promise<void> {
  // TODO: Implement start command
  console.log('Starting night shift...');
  throw new Error('Not implemented');
}

async function resumeCommand(): Promise<void> {
  // TODO: Implement resume command
  console.log('Resuming night shift...');
  throw new Error('Not implemented');
}

async function reportCommand(): Promise<void> {
  // TODO: Implement report command
  console.log('Generating morning report...');
  throw new Error('Not implemented');
}

async function statusCommand(): Promise<void> {
  // TODO: Implement status command
  console.log('Checking status...');
  throw new Error('Not implemented');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] || 'start';

  try {
    const config = loadConfig();

    switch (command) {
      case 'start':
        await startCommand();
        break;
      case 'resume':
        await resumeCommand();
        break;
      case 'report':
        await reportCommand();
        break;
      case 'status':
        await statusCommand();
        break;
      default:
        console.error(`Unknown command: ${command}`);
        process.exit(1);
    }
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(console.error);
}