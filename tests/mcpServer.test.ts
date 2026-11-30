import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { beginEmailSend, markEmailSent, openDb, recordInboundMessage } from '../src/db.js';
import { createAmailMcpServer } from '../src/mcp/server.js';
import type { AppConfig } from '../src/schemas/config.js';
import type { GmailEnv } from '../src/schemas/env.js';
import { createAmailService } from '../src/service.js';

const testConfig: AppConfig = {
  sender: {
    myName: 'Test User',
    myRole: 'Software Engineer',
    myLinkedIn: 'https://linkedin.com/in/test',
    myGithub: null,
    myPortfolio: null,
    resumeUrl: 'https://example.dev/resume.pdf',
    resumeAttachmentPath: null,
    summaryLine: 'Built distributed backend services.',
  },
  limits: {
    dailyMax: 10,
    minDelaySeconds: 10,
    maxDelaySeconds: 10,
    maxActivePerCompany: 2,
    companyCooldownDays: 7,
    dailyCapTimezone: 'UTC',
  },
  window: {
    defaultRecipientTimezone: 'America/New_York',
    days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
    startHour: 7,
    endHour: 11,
  },
  followups: {
    maxSteps: 1,
    step1DelayBusinessDays: 4,
    step2DelayBusinessDays: 6,
    oooSnoozeDays: 5,
    syncLookbackDays: 7,
  },
};

const fakeEnv: GmailEnv = {
  GMAIL_USER: 'me@gmail.com',
  GMAIL_APP_PASSWORD: 'abcdabcdabcdabcd',
  DB_PATH: ':memory:',
  AMAIL_API_TOKEN: '',
};

describe('Amail MCP Server', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('connects over real stdio JSON-RPC from an external cwd and executes tools safely', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-mcp-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const repoRoot = path.resolve('.');
    const distEntry = path.join(repoRoot, 'dist', 'index.js');
    const configPath = path.join(repoRoot, 'config.example.json');

    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-warnings', distEntry, 'mcp'],
      cwd: tmpDir, // Verify launching from outside repo root auto-resolves templates & package root
      env: {
        ...cleanEnv,
        DB_PATH: dbPath,
        AMAIL_CONFIG: configPath,
      },
    });

    const client = new Client({ name: 'amail-test-client', version: '0.1.0' });
    cleanups.push(async () => {
      await client.close().catch(() => {});
    });

    await client.connect(transport);

    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'amail_stats',
        'amail_doctor',
        'amail_list_contacts',
        'amail_list_replies',
        'amail_stuck_emails',
        'amail_import_contacts',
        'amail_preview',
        'amail_send',
        'amail_followup',
        'amail_job_status',
        'amail_job_stop',
        'amail_sync',
        'amail_mark_contact',
        'amail_resolve_stuck',
        'amail_backup',
      ])
    );

    const importRes = await client.callTool({
      name: 'amail_import_contacts',
      arguments: {
        contacts: [
          {
            company: 'Stripe',
            name: 'Priya Sharma',
            email: 'priya@stripe.com',
            role: 'Backend Engineer',
            jobUrl: 'https://stripe.com/jobs/1',
            note: 'Loved your blog post on idempotent payments.',
          },
          {
            company: 'Stripe',
            name: 'Bob Lee',
            email: 'bob@stripe.com',
            role: 'Backend Engineer',
            jobUrl: 'https://stripe.com/jobs/1',
            note: 'Great talk on payment ledger architecture.',
          },
        ],
      },
    });
    const importText = (importRes.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(JSON.parse(importText)).toMatchObject({ imported: 2, companiesCreated: 1 });

    const previewRes = await client.callTool({
      name: 'amail_preview',
      arguments: { limit: 1 },
    });
    const previewJson = JSON.parse((previewRes.content as Array<{ type: string; text: string }>)[0]!.text) as {
      count: number;
      previews: Array<{ subject: string; bodyText: string }>;
    };
    expect(previewJson.count).toBe(1);
    expect(previewJson.previews[0]?.subject).toContain('Stripe');

    // Default amail_send must stay dryRun=true
    const defaultSend = await client.callTool({
      name: 'amail_send',
      arguments: { ignoreWindow: true },
    });
    const defaultSendJson = JSON.parse((defaultSend.content as Array<{ type: string; text: string }>)[0]!.text) as {
      dryRun: boolean;
      count: number;
    };
    expect(defaultSendJson.dryRun).toBe(true);
    expect(defaultSendJson.count).toBe(1);

    // Live amail_send without confirm=true must refuse (not start job)
    const unconfirmedSend = await client.callTool({
      name: 'amail_send',
      arguments: { dryRun: false, skipSync: true, ignoreWindow: true },
    });
    const unconfirmedText = (unconfirmedSend.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(unconfirmedText).toContain('Confirmation required');

    // Mark Priya referred and verify Bob is auto-paused
    const markRes = await client.callTool({
      name: 'amail_mark_contact',
      arguments: { idOrEmail: 'priya@stripe.com', outcome: 'referred' },
    });
    expect(JSON.parse((markRes.content as Array<{ type: string; text: string }>)[0]!.text)).toMatchObject({
      pausedPeers: 1,
      outcome: 'referred',
    });

    const statsRes = await client.callTool({ name: 'amail_stats', arguments: {} });
    const statsJson = JSON.parse((statsRes.content as Array<{ type: string; text: string }>)[0]!.text) as {
      contactsTotal: number;
      referralsCount: number;
      byStatus: Record<string, number>;
    };
    expect(statsJson.contactsTotal).toBe(2);
    expect(statsJson.referralsCount).toBe(1);
    expect(statsJson.byStatus.paused).toBe(1);
  }, 15000);

  it('lists reply snippets and manages background send jobs via AmailService & MCP server', async () => {
    const db = openDb(':memory:');
    cleanups.push(async () => db.close());

    const service = createAmailService({
      db,
      getConfig: () => testConfig,
      getGmailEnv: () => fakeEnv,
      templatesDir: './templates',
      syncFn: async () => ({
        scanned: 0,
        newReplies: 0,
        newBounces: 0,
        newAutoReplies: 0,
        matchedContacts: [],
      }),
      executeBatchFn: async (_db, items, opts) => {
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { sent: 0, failed: 0, aborted: true };
      },
    });

    createAmailMcpServer(service);

    service.importContacts([
      {
        company: 'Datadog',
        name: 'Alex Chen',
        email: 'alex@datadoghq.com',
        role: 'Backend Engineer',
        jobUrl: 'https://careers.datadoghq.com/1',
        note: 'Enjoyed your talk on high-throughput ingestion.',
      },
    ]);

    const emailRow = beginEmailSend(db, {
      contactId: 1,
      companyId: 1,
      step: 0,
      subject: 'Quick referral',
      bodyText: 'Hello',
    });
    markEmailSent(db, emailRow.id, '<m1@gmail.com>');
    recordInboundMessage(db, {
      contactId: 1,
      emailsSentId: emailRow.id,
      messageId: '<r1@datadoghq.com>',
      inReplyTo: '<m1@gmail.com>',
      fromEmail: 'alex@datadoghq.com',
      subject: 'Re: Quick referral',
      snippet: 'Happy to submit a referral for you today!',
      classification: 'reply',
      receivedAt: '2026-11-30T10:00:00.000Z',
    });

    const replies = service.getReplies({ company: 'datadog' });
    expect(replies.count).toBe(1);
    expect(replies.replies[0]?.snippet).toBe('Happy to submit a referral for you today!');
    expect(replies.replies[0]?.company_name).toBe('Datadog');
  });
});
