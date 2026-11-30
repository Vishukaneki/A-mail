#!/usr/bin/env node
import { Command } from 'commander';
import pc from 'picocolors';
import { runBackupCommand } from './cli/commands/backup.js';
import { runDoctorCommand } from './cli/commands/doctor.js';
import { runFollowupCommand } from './cli/commands/followup.js';
import { runImportCommand } from './cli/commands/import.js';
import { runListCommand } from './cli/commands/list.js';
import { runMarkCommand } from './cli/commands/mark.js';
import { runMcpCommand } from './cli/commands/mcp.js';
import { runPreviewCommand } from './cli/commands/preview.js';
import { runRepliesCommand } from './cli/commands/replies.js';
import { runResolveCommand } from './cli/commands/resolve.js';
import { runSendCommand } from './cli/commands/send.js';
import { runServeCommand } from './cli/commands/serve.js';
import { runStatsCommand } from './cli/commands/stats.js';
import { runSyncCommand } from './cli/commands/sync.js';

const program = new Command();

program
  .name('amail')
  .description('Local-first referral outreach CLI with SQLite persistence, anti-spam pacing, and Gmail tracking')
  .version('0.1.0');

program
  .command('doctor')
  .description('Verify config.json, .env, SQLite, templates, and Gmail auth')
  .action(async () => {
    await runDoctorCommand();
  });

program
  .command('import')
  .description('Validate and import contacts from a JSON file into SQLite')
  .argument('<file>', 'Path to JSON array of referral contacts')
  .option('--strict', 'Abort the entire import if any item fails validation')
  .action((file: string, options: { strict?: boolean }) => {
    runImportCommand(file, options);
  });

program
  .command('preview')
  .description('Render pending referral emails in terminal without sending')
  .option('-i, --id <idOrEmail>', 'Preview a single contact by ID or email')
  .option('-l, --limit <n>', 'Max contacts to preview', '5')
  .action((options: { id?: string; limit?: string }) => {
    runPreviewCommand(options);
  });

program
  .command('send')
  .description('Send initial referral emails respecting daily cap, cooldowns, and recipient timezone window')
  .option('-l, --limit <n>', 'Max emails to send in this run')
  .option('--dry-run', 'Preview selected batch and rendered emails without sending')
  .option('-y, --yes', 'Skip interactive confirmation prompt')
  .option('--ignore-window', 'Bypass recipient-timezone send window check')
  .option('--skip-sync', 'Skip automatic pre-send Gmail IMAP sync')
  .action(
    async (options: {
      limit?: string;
      dryRun?: boolean;
      yes?: boolean;
      ignoreWindow?: boolean;
      skipSync?: boolean;
    }) => {
      await runSendCommand(options);
    }
  );

program
  .command('sync')
  .description('Check Gmail IMAP INBOX for replies, bounces, and out-of-office auto-replies')
  .action(async () => {
    await runSyncCommand();
  });

program
  .command('followup')
  .description('Send threaded follow-ups to non-responders due after configured business days')
  .option('-l, --limit <n>', 'Max follow-ups to send in this run')
  .option('--dry-run', 'Preview due follow-ups without sending')
  .option('-y, --yes', 'Skip interactive confirmation prompt')
  .option('--ignore-window', 'Bypass recipient-timezone send window check')
  .option('--skip-sync', 'Skip automatic pre-followup Gmail IMAP sync')
  .action(
    async (options: {
      limit?: string;
      dryRun?: boolean;
      yes?: boolean;
      ignoreWindow?: boolean;
      skipSync?: boolean;
    }) => {
      await runFollowupCommand(options);
    }
  );

program
  .command('list')
  .description('List tracked companies and contacts')
  .option('-s, --status <status>', 'Filter by contact status')
  .option('-c, --company <name>', 'Filter by company name')
  .action((options: { status?: string; company?: string }) => {
    runListCommand(options);
  });

program
  .command('mark')
  .description('Update outcome for a contact (referred pauses remaining new contacts at that company)')
  .argument('<idOrEmail>', 'Contact ID or email address')
  .requiredOption('-o, --outcome <outcome>', 'referred | coffee_chat | declined | opted_out')
  .action((idOrEmail: string, options: { outcome: string }) => {
    runMarkCommand(idOrEmail, options);
  });

program
  .command('resolve')
  .description('Resolve an email stuck in "sending" state after a crash')
  .argument('<emailId>', 'Email ID from emails_sent')
  .option('--sent', 'Mark as sent (you verified it is in Gmail Sent)')
  .option('--failed', 'Mark as failed (you verified it was NOT sent)')
  .option('--message-id <id>', 'Optional Message-ID if known')
  .option('--reason <text>', 'Optional failure note')
  .action((emailId: string, options: { sent?: boolean; failed?: boolean; messageId?: string; reason?: string }) => {
    runResolveCommand(emailId, options);
  });

program
  .command('backup')
  .description('Create a WAL-consistent SQLite backup snapshot')
  .option('-o, --out <path>', 'Custom destination file path')
  .action(async (options: { out?: string }) => {
    await runBackupCommand(options);
  });

program
  .command('stats')
  .description('Show outreach funnel, reply rate, and remaining daily quota')
  .action(() => {
    runStatsCommand();
  });

program
  .command('serve')
  .description('Start a local HTTP JSON API server for Amail')
  .option('-p, --port <port>', 'Port to listen on', '3456')
  .option('-H, --host <host>', 'Host interface to bind', '127.0.0.1')
  .option('--allow-unauthenticated', 'Allow non-localhost binding without AMAIL_API_TOKEN')
  .action(async (options: { port?: string; host?: string; allowUnauthenticated?: boolean }) => {
    await runServeCommand(options);
  });

program
  .command('replies')
  .description('View synced replies, bounces, and out-of-office snippets')
  .option('-t, --classification <type>', 'reply | bounce | auto_reply')
  .option('-c, --company <name>', 'Filter by company name')
  .option('--contact <query>', 'Filter by contact name or email')
  .option('-l, --limit <n>', 'Max rows to show', '50')
  .action((options: { classification?: string; company?: string; contact?: string; limit?: string }) => {
    runRepliesCommand(options);
  });

program
  .command('mcp')
  .description('Run Amail as an MCP server over stdio for AI agents')
  .option('--root <dir>', 'Project root directory containing config.json, .env, data/, and templates/')
  .action(async (options: { root?: string }) => {
    await runMcpCommand(options);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(pc.red(`Error: ${(err as Error).message}`));
  process.exitCode = 1;
});
