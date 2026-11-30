import { describe, expect, it } from 'vitest';
import {
  beginEmailSend,
  findStuckSendingEmails,
  importContactsBatch,
  markContactOutcome,
  markEmailSent,
  openDb,
  resolveStuckEmail,
} from '../src/db.js';
import { selectSendCandidates } from '../src/engine/queuePlanner.js';
import type { AppConfig } from '../src/schemas/config.js';
import type { ContactImportItem } from '../src/schemas/contactImport.js';
import { getStartOfDayUtcIso } from '../src/utils/time.js';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    sender: {
      myName: 'Test User',
      myRole: 'SWE',
      myLinkedIn: null,
      myGithub: null,
      myPortfolio: null,
      resumeUrl: null,
      resumeAttachmentPath: null,
      summaryLine: '',
    },
    limits: {
      dailyMax: 5,
      minDelaySeconds: 120,
      maxDelaySeconds: 360,
      maxActivePerCompany: 2,
      companyCooldownDays: 7,
      dailyCapTimezone: 'Asia/Kolkata',
      ...overrides.limits,
    },
    window: {
      defaultRecipientTimezone: 'America/New_York',
      days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      startHour: 7,
      endHour: 11,
      ...overrides.window,
    },
    followups: {
      maxSteps: 1,
      step1DelayBusinessDays: 4,
      step2DelayBusinessDays: 6,
      oooSnoozeDays: 5,
      syncLookbackDays: 7,
      ...overrides.followups,
    },
  };
}

function makeItem(overrides: Partial<ContactImportItem> & { email: string; company: string }): ContactImportItem {
  return {
    name: 'Test Contact',
    role: 'Backend Engineer',
    jobUrl: 'https://example.dev/jobs/1',
    note: 'Really liked your team post on payment reliability.',
    template: 'referral-default',
    priority: 0,
    ...overrides,
  };
}

describe('Queue selection, cooldowns, timezone daily cap, and stuck sending guard', () => {
  it('computes UTC start-of-day accurately for configured timezone (Asia/Kolkata +05:30)', () => {
    // 2026-11-30 01:00 IST == 2026-11-29 19:30 UTC -> start of IST day is 2026-11-29T18:30:00.000Z
    const now = new Date('2026-11-29T19:30:00.000Z');
    const startUtc = getStartOfDayUtcIso('Asia/Kolkata', now);
    expect(startUtc).toBe('2026-11-29T18:30:00.000Z');
  });

  it('enforces daily cap using configured timezone boundary rather than SQLite localtime', () => {
    const db = openDb(':memory:');
    const cfg = makeConfig({ limits: { dailyMax: 2, minDelaySeconds: 120, maxDelaySeconds: 360, maxActivePerCompany: 2, companyCooldownDays: 7, dailyCapTimezone: 'Asia/Kolkata' } });

    importContactsBatch(
      db,
      [
        makeItem({ company: 'Alpha', email: 'a@alpha.com' }),
        makeItem({ company: 'Beta', email: 'b@beta.com' }),
        makeItem({ company: 'Gamma', email: 'c@gamma.com' }),
      ],
      'batch.json'
    );

    // Manually insert 1 sent email BEFORE today's IST midnight (18:29Z) and 1 AFTER (18:31Z)
    db.prepare(
      `INSERT INTO emails_sent (contact_id, company_id, step, subject, body_text, message_id, status, created_at, sent_at)
       VALUES (1, 1, 0, 's', 'b', '<m1@test>', 'sent', '2026-11-29T18:29:00.000Z', '2026-11-29T18:29:00.000Z')`
    ).run();
    db.prepare(
      `INSERT INTO emails_sent (contact_id, company_id, step, subject, body_text, message_id, status, created_at, sent_at)
       VALUES (2, 2, 0, 's', 'b', '<m2@test>', 'sent', '2026-11-29T18:31:00.000Z', '2026-11-29T18:31:00.000Z')`
    ).run();
    db.prepare("UPDATE contacts SET status = 'contacted' WHERE id IN (1, 2)").run();

    // At 2026-11-30 09:00 EST (Monday) = 2026-11-30T14:00:00Z (Monday 19:30 IST -> same IST day? Wait: 2026-11-30T14:00Z is 19:30 IST on Nov 30; let's check Nov 30 01:00 IST -> 14:00Z is still Nov 30 IST while 18:31Z on Nov 29 is Nov 30 00:01 IST!)
    const checkNow = new Date('2026-11-30T14:00:00.000Z'); // Monday 09:00 EST and Monday 19:30 IST
    const plan = selectSendCandidates(db, cfg, { now: checkNow });

    expect(plan.sentToday).toBe(1);
    expect(plan.remainingDailyQuota).toBe(1);
    expect(plan.selected.map((c) => c.email)).toEqual(['c@gamma.com']);
    db.close();
  });

  it('enforces per-company cooldown within a single batch and across days', () => {
    const db = openDb(':memory:');
    const cfg = makeConfig();

    importContactsBatch(
      db,
      [
        makeItem({ company: 'Stripe', email: 'p1@stripe.com', name: 'One' }),
        makeItem({ company: 'Stripe Inc.', email: 'p2@stripe.com', name: 'Two' }),
        makeItem({ company: 'Datadog', email: 'd1@datadoghq.com', name: 'Three' }),
      ],
      'batch.json'
    );

    // Monday 2026-11-30 08:30 EST -> 13:30:00Z (inside 7-11 EST window)
    const mondayMorningEst = new Date('2026-11-30T13:30:00.000Z');
    const plan = selectSendCandidates(db, cfg, { now: mondayMorningEst });

    expect(plan.selected.map((c) => c.email)).toEqual(['p1@stripe.com', 'd1@datadoghq.com']);
    expect(plan.skipped.some((s) => s.contact.email === 'p2@stripe.com' && s.reason === 'company_cooldown')).toBe(true);
    db.close();
  });

  it('respects recipient-timezone window and per-contact timezone overrides', () => {
    const db = openDb(':memory:');
    const cfg = makeConfig();

    importContactsBatch(
      db,
      [
        makeItem({ company: 'EastCo', email: 'e@east.com', timezone: 'America/New_York' }),
        makeItem({ company: 'WestCo', email: 'w@west.com', timezone: 'America/Los_Angeles' }),
      ],
      'batch.json'
    );

    // Monday 2026-11-30 13:30Z = 08:30 EST (IN window) and 05:30 PST (OUTSIDE 7-11 window)
    const now = new Date('2026-11-30T13:30:00.000Z');
    const plan = selectSendCandidates(db, cfg, { now });

    expect(plan.selected.map((c) => c.email)).toEqual(['e@east.com']);
    expect(plan.skipped.find((s) => s.contact.email === 'w@west.com')?.reason).toBe('outside_recipient_window');
    db.close();
  });

  it('never retries stuck sending rows and lets user resolve them cleanly', () => {
    const db = openDb(':memory:');
    const cfg = makeConfig();

    importContactsBatch(db, [makeItem({ company: 'Stripe', email: 'stuck@stripe.com' })], 'batch.json');

    const row = beginEmailSend(db, {
      contactId: 1,
      companyId: 1,
      step: 0,
      subject: 'Sub',
      bodyText: 'Body',
    });

    expect(findStuckSendingEmails(db)).toHaveLength(1);

    const plan = selectSendCandidates(db, cfg, { ignoreWindow: true });
    expect(plan.selected).toHaveLength(0);

    resolveStuckEmail(db, row.id, 'sent', { messageId: '<confirmed@gmail.com>' });
    expect(findStuckSendingEmails(db)).toHaveLength(0);

    const updated = db.prepare('SELECT status FROM contacts WHERE id = 1').get() as { status: string };
    expect(updated.status).toBe('contacted');
    db.close();
  });

  it('auto-pauses remaining new contacts at a company when one contact is marked referred', () => {
    const db = openDb(':memory:');
    importContactsBatch(
      db,
      [
        makeItem({ company: 'Stripe', email: 'a@stripe.com' }),
        makeItem({ company: 'Stripe', email: 'b@stripe.com' }),
        makeItem({ company: 'Figma', email: 'f@figma.com' }),
      ],
      'batch.json'
    );

    const e = beginEmailSend(db, { contactId: 1, companyId: 1, step: 0, subject: 'Hi', bodyText: 'Body' });
    markEmailSent(db, e.id, '<m1@gmail.com>');

    const { pausedPeers } = markContactOutcome(db, 1, 'referred');
    expect(pausedPeers).toBe(1);

    const b = db.prepare('SELECT status FROM contacts WHERE id = 2').get() as { status: string };
    const f = db.prepare('SELECT status FROM contacts WHERE id = 3').get() as { status: string };
    expect(b.status).toBe('paused');
    expect(f.status).toBe('new');
    db.close();
  });
});
