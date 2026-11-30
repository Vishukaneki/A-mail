import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { createAmailHttpServer } from '../src/http/server.js';
import type { AppConfig } from '../src/schemas/config.js';
import type { GmailEnv } from '../src/schemas/env.js';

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

const fakeGmailEnv: GmailEnv = {
  GMAIL_USER: 'me@gmail.com',
  GMAIL_APP_PASSWORD: 'abcdabcdabcdabcd',
  DB_PATH: ':memory:',
  AMAIL_API_TOKEN: 'secret-token-123',
};

describe('Amail HTTP API server', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
  });

  async function startTestServer(options: {
    apiToken?: string;
    executeBatchFn?: Parameters<typeof createAmailHttpServer>[0]['executeBatchFn'];
  } = {}) {
    const db = openDb(':memory:');
    const instance = createAmailHttpServer({
      db,
      getConfig: () => testConfig,
      getGmailEnv: () => fakeGmailEnv,
      apiToken: options.apiToken,
      templatesDir: './templates',
      syncFn: async () => ({
        scanned: 0,
        newReplies: 0,
        newBounces: 0,
        newAutoReplies: 0,
        matchedContacts: [],
      }),
      executeBatchFn: options.executeBatchFn,
    });

    await new Promise<void>((resolve) => {
      instance.server.listen(0, '127.0.0.1', () => resolve());
    });

    const addr = instance.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral HTTP port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    closers.push(async () => {
      instance.stopActiveJob();
      await instance.waitForActiveJob();
      await new Promise<void>((resolve) => instance.server.close(() => resolve()));
      db.close();
    });

    return { baseUrl, db, instance };
  }

  it('enforces Bearer token auth when apiToken is set while leaving /health accessible', async () => {
    const { baseUrl } = await startTestServer({ apiToken: 'secret-token-123' });

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: 'amail', stuckSendingCount: 0 });

    const unauth = await fetch(`${baseUrl}/stats`);
    expect(unauth.status).toBe(401);

    const auth = await fetch(`${baseUrl}/stats`, {
      headers: { Authorization: 'Bearer secret-token-123' },
    });
    expect(auth.status).toBe(200);
    const statsJson = (await auth.json()) as { dailyMax: number; contactsTotal: number };
    expect(statsJson.dailyMax).toBe(10);
    expect(statsJson.contactsTotal).toBe(0);
  });

  it('imports contacts, previews, requires confirmation on send, and runs background send job cleanly', async () => {
    let releaseBatch!: () => void;
    const batchHold = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });

    const { baseUrl } = await startTestServer({
      executeBatchFn: async (_db, items, opts) => {
        for (let i = 0; i < items.length; i++) {
          if (opts.signal?.aborted) {
            return { sent: i, failed: 0, aborted: true };
          }
          opts.onProgress?.({
            index: i + 1,
            total: items.length,
            email: items[i]!.contact.email,
            company: items[i]!.contact.company_name,
            step: items[i]!.step,
            status: 'sent',
            messageId: `<mock-${i + 1}@gmail.com>`,
          });
        }
        await batchHold;
        return { sent: items.length, failed: 0, aborted: Boolean(opts.signal?.aborted) };
      },
    });

    const importRes = await fetch(`${baseUrl}/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        {
          company: 'Stripe',
          name: 'Priya Sharma',
          email: 'priya@stripe.com',
          role: 'Backend Engineer',
          jobUrl: 'https://stripe.com/jobs/1',
          note: 'Loved your post on idempotent payments.',
        },
        {
          company: 'Stripe',
          name: 'Bob Lee',
          email: 'bob@stripe.com',
          role: 'Backend Engineer',
          jobUrl: 'https://stripe.com/jobs/1',
          note: 'Read your talk notes on distributed ledgers.',
        },
      ]),
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as { imported: number; companiesCreated: number };
    expect(importBody).toMatchObject({ imported: 2, companiesCreated: 1 });

    const listRes = await fetch(`${baseUrl}/contacts?company=stripe`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { count: number };
    expect(listBody.count).toBe(2);

    const previewRes = await fetch(`${baseUrl}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 1 }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as { count: number; previews: Array<{ subject: string }> };
    expect(previewBody.count).toBe(1);
    expect(previewBody.previews[0]?.subject).toContain('Stripe');

    // Dry-run works without confirm
    const dryRes = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true, ignoreWindow: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as { count: number; dryRun: boolean };
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.count).toBe(1); // Company cooldown selects only 1 of the 2 Stripe contacts

    // Live send without confirm: true must return 400
    const unconfirmed = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ignoreWindow: true }),
    });
    expect(unconfirmed.status).toBe(400);

    // Live send with confirm: true returns 202 and starts job
    const started = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, ignoreWindow: true }),
    });
    expect(started.status).toBe(202);
    const startedBody = (await started.json()) as { started: boolean; job: { state: string; total: number } };
    expect(startedBody.started).toBe(true);
    expect(startedBody.job.total).toBe(1);

    // Concurrent send while running returns 409 Conflict
    const conflict = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, ignoreWindow: true }),
    });
    expect(conflict.status).toBe(409);

    // Stop job cleanly or release and check job status
    releaseBatch();
    await new Promise((r) => setTimeout(r, 20));
    const statusRes = await fetch(`${baseUrl}/jobs/status`);
    const statusBody = (await statusRes.json()) as { activeJob: unknown; lastJob: { state: string; sent: number } };
    expect(statusBody.activeJob).toBeNull();
    expect(statusBody.lastJob.state).toBe('completed');
    expect(statusBody.lastJob.sent).toBe(1);

    // Mark Priya referred via HTTP and verify Bob is auto-paused
    const markRes = await fetch(`${baseUrl}/contacts/${encodeURIComponent('priya@stripe.com')}/mark`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: 'referred' }),
    });
    expect(markRes.status).toBe(200);
    const markBody = (await markRes.json()) as { pausedPeers: number };
    expect(markBody.pausedPeers).toBe(1);

    const repliesRes = await fetch(`${baseUrl}/replies`);
    expect(repliesRes.status).toBe(200);
    expect(await repliesRes.json()).toMatchObject({ count: 0, replies: [] });
  });

  it('supports aborting a running background job via POST /jobs/stop and dry-running /followup', async () => {
    const { baseUrl } = await startTestServer({
      executeBatchFn: async (_db, items, opts) => {
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { sent: 0, failed: 0, aborted: true };
      },
    });

    await fetch(`${baseUrl}/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        {
          company: 'Figma',
          name: 'Sam Patel',
          email: 'sam@figma.com',
          role: 'Frontend Engineer',
          jobUrl: 'https://figma.com/jobs/1',
          note: 'Loved your talk on WebGL canvas rendering.',
        },
      ]),
    });

    const started = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, ignoreWindow: true }),
    });
    expect(started.status).toBe(202);

    const stopRes = await fetch(`${baseUrl}/jobs/stop`, { method: 'POST' });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toMatchObject({ stopping: true });

    await new Promise((r) => setTimeout(r, 25));
    const statusRes = await fetch(`${baseUrl}/jobs/status`);
    const statusBody = (await statusRes.json()) as { lastJob: { state: string } };
    expect(statusBody.lastJob.state).toBe('aborted');

    const fuDry = await fetch(`${baseUrl}/followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true, ignoreWindow: true }),
    });
    expect(fuDry.status).toBe(200);
    expect(await fuDry.json()).toMatchObject({ dryRun: true, kind: 'followup', count: 0 });
  });
});
