import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AmailServiceError, type AmailService } from '../service.js';

const SERVER_INSTRUCTIONS = `You are connected to Amail, a local-first Gmail referral outreach tool backed by SQLite.
Follow these safety rules when calling Amail tools:
1. Every contact requires: company, name, email, role, jobUrl (http/https), and a genuine personalized "note" (>= 5 chars). Never invent fake emails or generic filler notes.
2. NEVER call amail_send or amail_followup with dryRun=false and confirm=true on your own initiative. Always preview first (amail_preview or amail_send/amail_followup with dryRun=true), show the user the recipients, subjects, notes, and email bodies, and wait for explicit user approval.
3. amail_send and amail_followup run in the background with anti-spam delays when confirmed; use amail_job_status to monitor progress and amail_job_stop to cancel safely.
4. Use amail_sync followed by amail_list_replies to inspect responses, bounces, and out-of-office snoozes. When someone agrees to refer the user, call amail_mark_contact with outcome="referred" to auto-pause other pending contacts at that company.`;

const McpContactInputSchema = z.object({
  company: z.string().describe('Target company name (e.g. "Stripe")'),
  name: z.string().describe('Full name of the employee or recruiter'),
  email: z.string().describe('Contact email address'),
  role: z.string().describe('Target job title you are applying for'),
  jobUrl: z.string().describe('URL to the job posting (http/https)'),
  note: z.string().describe('Personalized 1-2 sentence hook explaining why you reached out to this person (>= 5 chars)'),
  contactTitle: z.string().optional().describe('Contact current role/title at the company'),
  linkedinUrl: z.string().optional().describe('Contact LinkedIn profile URL'),
  timezone: z.string().optional().describe('Recipient IANA timezone (e.g. "America/Los_Angeles")'),
  template: z.string().optional().describe('Template name (defaults to "referral-default")'),
  resumeVersion: z.string().optional().describe('Optional resume version tag for tracking'),
  priority: z.number().int().optional().describe('Queue priority (-10 to 100, higher sends first)'),
});

function okResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errResult(err: unknown): CallToolResult {
  const message =
    err instanceof AmailServiceError && err.details
      ? `${err.message}\n${JSON.stringify(err.details, null, 2)}`
      : (err as Error).message || String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

async function runTool(fn: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    const out = await fn();
    return okResult(out);
  } catch (err) {
    return errResult(err);
  }
}

export function createAmailMcpServer(service: AmailService): McpServer {
  const server = new McpServer(
    { name: 'amail', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.registerTool(
    'amail_stats',
    {
      title: 'Outreach Stats & Daily Quota',
      description: 'Get total companies, contacts by status, daily quota sent/remaining in configured timezone, reply rate, referrals, and stuck row count.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    () => runTool(() => service.getStats())
  );

  server.registerTool(
    'amail_doctor',
    {
      title: 'Verify Amail Setup & Gmail Auth',
      description: 'Check config.json, .env credentials, SQLite status, templates, resume attachment, and live Gmail SMTP + IMAP connectivity.',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    () => runTool(() => service.runDoctor())
  );

  server.registerTool(
    'amail_list_contacts',
    {
      title: 'List Contacts',
      description: 'List tracked referral contacts and company details, optionally filtered by status or company name.',
      inputSchema: {
        status: z
          .enum(['new', 'contacted', 'followup_1_sent', 'followup_2_sent', 'replied', 'bounced', 'opted_out', 'paused'])
          .optional()
          .describe('Filter by contact status'),
        company: z.string().optional().describe('Case-insensitive company name filter'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (args) => runTool(() => service.getContacts({ status: args.status, company: args.company }))
  );

  server.registerTool(
    'amail_list_replies',
    {
      title: 'List Synced Replies & Bounces',
      description: 'List synced replies, bounces, and out-of-office messages including sender, subject, and text snippets.',
      inputSchema: {
        classification: z.enum(['reply', 'bounce', 'auto_reply']).optional().describe('Filter by inbound classification'),
        company: z.string().optional().describe('Filter by company name'),
        contact: z.string().optional().describe('Filter by contact name or email'),
        limit: z.number().int().min(1).max(100).optional().describe('Max replies to return (default 50)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (args) => runTool(() => service.getReplies(args))
  );

  server.registerTool(
    'amail_stuck_emails',
    {
      title: 'List Stuck Sending Emails',
      description: 'List any emails stuck in "sending" state due to an unclean crash so they can be checked in Gmail Sent and resolved.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    () => runTool(() => service.getStuckEmails())
  );

  server.registerTool(
    'amail_import_contacts',
    {
      title: 'Import Referral Contacts',
      description: 'Validate and import an array of referral contacts into SQLite with automatic deduplication and company normalization.',
      inputSchema: {
        contacts: z.array(McpContactInputSchema).min(1).describe('Array of referral contacts to validate and import'),
        source: z.string().optional().describe('Batch source label (defaults to "mcp")'),
        strict: z.boolean().optional().describe('If true, reject entire batch when any item fails validation'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) => runTool(() => service.importContacts(args.contacts, args.source ?? 'mcp', args.strict ?? false))
  );

  server.registerTool(
    'amail_preview',
    {
      title: 'Preview Rendered Referral Emails',
      description: 'Render exact subject and plain-text body for pending "new" contacts or a specific contact ID/email without sending.',
      inputSchema: {
        id: z.string().optional().describe('Optional contact ID or email to preview'),
        limit: z.number().int().min(1).max(50).optional().describe('Max pending contacts to preview (default 5)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (args) => runTool(() => service.previewContacts(args))
  );

  server.registerTool(
    'amail_send',
    {
      title: 'Send Initial Referral Emails',
      description:
        'Select eligible contacts respecting daily quota, company cooldowns, and recipient timezone window. Defaults to dryRun=true. To actually send in the background, set dryRun=false AND confirm=true ONLY after user approval.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Max emails to include in this batch'),
        dryRun: z.boolean().optional().default(true).describe('If true (default), only preview eligible batch without sending'),
        confirm: z.boolean().optional().default(false).describe('Must be true along with dryRun=false to actually send emails'),
        ignoreWindow: z.boolean().optional().default(false).describe('Bypass recipient-timezone send window check'),
        skipSync: z.boolean().optional().default(false).describe('Skip automatic pre-send Gmail IMAP sync'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => runTool(async () => (await service.runOutreach('send', args)).payload)
  );

  server.registerTool(
    'amail_followup',
    {
      title: 'Send Threaded Follow-Up Emails',
      description:
        'Find non-responders due for a polite threaded follow-up after configured business days. Defaults to dryRun=true. Set dryRun=false AND confirm=true ONLY after user approval.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Max follow-ups to include in this batch'),
        dryRun: z.boolean().optional().default(true).describe('If true (default), only preview due follow-ups without sending'),
        confirm: z.boolean().optional().default(false).describe('Must be true along with dryRun=false to actually send follow-ups'),
        ignoreWindow: z.boolean().optional().default(false).describe('Bypass recipient-timezone send window check'),
        skipSync: z.boolean().optional().default(false).describe('Skip automatic pre-followup Gmail IMAP sync'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => runTool(async () => (await service.runOutreach('followup', args)).payload)
  );

  server.registerTool(
    'amail_job_status',
    {
      title: 'Check Background Send Job Status',
      description: 'Inspect progress of the currently running or most recent background send/followup batch.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    () => runTool(() => service.getJobState())
  );

  server.registerTool(
    'amail_job_stop',
    {
      title: 'Stop Running Send Job',
      description: 'Gracefully abort an active background send/followup job without corrupting SQLite state.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    () => runTool(() => service.stopActiveJob())
  );

  server.registerTool(
    'amail_sync',
    {
      title: 'Sync Gmail Inbox (Replies, Bounces, OOO)',
      description: 'Check Gmail IMAP INBOX for recent replies, delivery bounces, and out-of-office auto-replies, updating SQLite statuses.',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    () => runTool(() => service.syncInbox())
  );

  server.registerTool(
    'amail_mark_contact',
    {
      title: 'Mark Contact Outcome',
      description:
        'Update a contact outcome (referred, coffee_chat, declined, opted_out). Marking "referred" automatically pauses remaining "new" contacts at that company.',
      inputSchema: {
        idOrEmail: z.string().describe('Contact numeric ID or email address'),
        outcome: z.enum(['referred', 'coffee_chat', 'declined', 'opted_out']).describe('Outcome to record'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) => runTool(() => service.markContact(args.idOrEmail, args.outcome))
  );

  server.registerTool(
    'amail_resolve_stuck',
    {
      title: 'Resolve Stuck Sending Email',
      description: 'Resolve an email stuck in "sending" state after confirming in Gmail Sent whether it was actually delivered or failed.',
      inputSchema: {
        emailId: z.number().int().positive().describe('Email row ID from amail_stuck_emails'),
        resolution: z.enum(['sent', 'failed']).describe('Whether the email was delivered or failed'),
        messageId: z.string().optional().describe('Optional Message-ID if resolution is "sent"'),
        reason: z.string().optional().describe('Optional failure note if resolution is "failed"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) =>
      runTool(() =>
        service.resolveStuck(args.emailId, args.resolution, {
          messageId: args.messageId,
          reason: args.reason,
        })
      )
  );

  server.registerTool(
    'amail_backup',
    {
      title: 'Backup SQLite Database',
      description: 'Create a WAL-consistent SQLite backup snapshot on disk.',
      inputSchema: {
        out: z.string().optional().describe('Optional custom output path (defaults to backups/amail-<timestamp>.db)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args) => runTool(() => service.backup(args.out))
  );

  return server;
}
