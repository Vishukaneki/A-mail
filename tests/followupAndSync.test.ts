import { describe, expect, it } from 'vitest';
import { beginEmailSend, importContactsBatch, markEmailSent, openDb, recordInboundMessage } from '../src/db.js';
import { extractBounceRecipientFromText, matchInboundCandidate } from '../src/email/imapSync.js';
import { selectFollowupCandidates } from '../src/engine/followupPlanner.js';
import type { AppConfig } from '../src/schemas/config.js';

const cfg: AppConfig = {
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
    dailyMax: 15,
    minDelaySeconds: 120,
    maxDelaySeconds: 360,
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

describe('Follow-up timing and reply/bounce matching', () => {
  it('waits 4 business days (skipping weekend) before queuing threaded follow-up step 1', () => {
    const db = openDb(':memory:');
    importContactsBatch(
      db,
      [
        {
          company: 'Stripe',
          name: 'Priya Sharma',
          email: 'priya@stripe.com',
          role: 'Backend Engineer',
          jobUrl: 'https://stripe.com/jobs/1',
          note: 'Loved your blog post on idempotent payments.',
          template: 'referral-default',
          priority: 0,
        },
      ],
      'batch.json'
    );

    const row = beginEmailSend(db, {
      contactId: 1,
      companyId: 1,
      step: 0,
      subject: 'Quick referral question — Backend Engineer at Stripe',
      bodyText: 'Hello',
    });
    markEmailSent(db, row.id, '<step0@gmail.com>');

    // Pin initial sent_at to Thursday 2026-11-26 14:00Z (09:00 EST)
    // +4 business days = Fri (1), Mon (2), Tue (3), Wed 2026-12-02 14:00Z (4)
    const thuSent = '2026-11-26T14:00:00.000Z';
    db.prepare('UPDATE emails_sent SET sent_at = ? WHERE id = 1').run(thuSent);
    db.prepare('UPDATE contacts SET last_contacted_at = ? WHERE id = 1').run(thuSent);

    // On Tuesday 2026-12-01 14:00Z (only 3 business days later): not due yet
    const tueCheck = selectFollowupCandidates(db, cfg, { now: new Date('2026-12-01T14:00:00.000Z') });
    expect(tueCheck.selected).toHaveLength(0);
    expect(tueCheck.skipped[0]?.reason).toBe('not_due_yet');

    // On Wednesday 2026-12-02 14:00Z (09:00 EST, 4 business days later): due and threaded!
    const wedCheck = selectFollowupCandidates(db, cfg, { now: new Date('2026-12-02T14:00:00.000Z') });
    expect(wedCheck.selected).toHaveLength(1);
    expect(wedCheck.selected[0]?.nextStep).toBe(1);
    expect(wedCheck.selected[0]?.inReplyTo).toBe('<step0@gmail.com>');
    expect(wedCheck.selected[0]?.references).toEqual(['<step0@gmail.com>']);
    db.close();
  });

  it('matches replies by In-Reply-To, deduplicates message_id, and suppresses follow-ups', () => {
    const db = openDb(':memory:');
    importContactsBatch(
      db,
      [
        {
          company: 'Stripe',
          name: 'Priya Sharma',
          email: 'priya@stripe.com',
          role: 'Backend Engineer',
          jobUrl: 'https://stripe.com/jobs/1',
          note: 'Loved your blog post on idempotent payments.',
          template: 'referral-default',
          priority: 0,
        },
      ],
      'batch.json'
    );

    const row = beginEmailSend(db, {
      contactId: 1,
      companyId: 1,
      step: 0,
      subject: 'Quick referral',
      bodyText: 'Hello',
    });
    markEmailSent(db, row.id, '<orig-1@gmail.com>');

    const match = matchInboundCandidate(
      db,
      {
        uid: 101,
        messageId: '<reply-1@stripe.com>',
        fromEmail: 'priya.alt@stripe.com',
        subject: 'Re: Quick referral',
        inReplyTo: '<orig-1@gmail.com>',
        references: ['<orig-1@gmail.com>'],
        autoSubmitted: null,
        xAutoReply: null,
        xAutoResponseSuppress: null,
        xFailedRecipients: [],
        receivedAt: '2026-11-30T10:00:00.000Z',
      },
      'me@gmail.com'
    );

    expect(match).toEqual({
      matched: true,
      contactId: 1,
      emailsSentId: row.id,
      classification: 'reply',
    });

    const first = recordInboundMessage(db, {
      contactId: 1,
      emailsSentId: row.id,
      messageId: '<reply-1@stripe.com>',
      inReplyTo: '<orig-1@gmail.com>',
      fromEmail: 'priya.alt@stripe.com',
      classification: 'reply',
      receivedAt: '2026-11-30T10:00:00.000Z',
    });
    const dup = recordInboundMessage(db, {
      contactId: 1,
      emailsSentId: row.id,
      messageId: '<reply-1@stripe.com>',
      inReplyTo: '<orig-1@gmail.com>',
      fromEmail: 'priya.alt@stripe.com',
      classification: 'reply',
      receivedAt: '2026-11-30T10:00:00.000Z',
    });

    expect(first.created).toBe(true);
    expect(dup.created).toBe(false);

    const contact = db.prepare('SELECT status FROM contacts WHERE id = 1').get() as { status: string };
    expect(contact.status).toBe('replied');

    // Follow-up planner must skip replied contacts
    const fu = selectFollowupCandidates(db, cfg, { ignoreWindow: true, now: new Date('2026-12-10T14:00:00.000Z') });
    expect(fu.selected).toHaveLength(0);
    db.close();
  });

  it('detects bounces via mailer-daemon headers/DSN text and marks do_not_contact', () => {
    const db = openDb(':memory:');
    importContactsBatch(
      db,
      [
        {
          company: 'Acme',
          name: 'Bad Email',
          email: 'nobody@acme.com',
          role: 'Engineer',
          jobUrl: 'https://acme.com/jobs/1',
          note: 'Saw your recent launch on Hacker News.',
          template: 'referral-default',
          priority: 0,
        },
      ],
      'batch.json'
    );

    const row = beginEmailSend(db, {
      contactId: 1,
      companyId: 1,
      step: 0,
      subject: 'Hi',
      bodyText: 'Body',
    });
    markEmailSent(db, row.id, '<bounce-orig@gmail.com>');

    const bounceMatch = matchInboundCandidate(
      db,
      {
        uid: 202,
        messageId: '<dsn-1@googlemail.com>',
        fromEmail: 'mailer-daemon@googlemail.com',
        subject: 'Delivery Status Notification (Failure)',
        inReplyTo: null,
        references: [],
        autoSubmitted: 'auto-replied',
        xAutoReply: null,
        xAutoResponseSuppress: null,
        xFailedRecipients: ['nobody@acme.com'],
        receivedAt: '2026-11-30T10:05:00.000Z',
      },
      'me@gmail.com'
    );

    expect(bounceMatch).toEqual({
      matched: true,
      contactId: 1,
      emailsSentId: null,
      classification: 'bounce',
    });

    recordInboundMessage(db, {
      contactId: 1,
      messageId: '<dsn-1@googlemail.com>',
      fromEmail: 'mailer-daemon@googlemail.com',
      classification: 'bounce',
      receivedAt: '2026-11-30T10:05:00.000Z',
    });

    const contact = db.prepare('SELECT status, do_not_contact FROM contacts WHERE id = 1').get() as {
      status: string;
      do_not_contact: number;
    };
    expect(contact.status).toBe('bounced');
    expect(contact.do_not_contact).toBe(1);

    const extracted = extractBounceRecipientFromText(
      'Final-Recipient: rfc822; nobody@acme.com\nAction: failed',
      'me@gmail.com'
    );
    expect(extracted).toContain('nobody@acme.com');
    db.close();
  });

  it('snoozes follow-ups on OOO auto-reply without falsely marking contact as replied', () => {
    const db = openDb(':memory:');
    importContactsBatch(
      db,
      [
        {
          company: 'Stripe',
          name: 'Priya Sharma',
          email: 'priya@stripe.com',
          role: 'Backend Engineer',
          jobUrl: 'https://stripe.com/jobs/1',
          note: 'Loved your blog post on idempotent payments.',
          template: 'referral-default',
          priority: 0,
        },
      ],
      'batch.json'
    );

    const row = beginEmailSend(db, { contactId: 1, companyId: 1, step: 0, subject: 'Hi', bodyText: 'Body' });
    markEmailSent(db, row.id, '<ooo-orig@gmail.com>');
    db.prepare("UPDATE emails_sent SET sent_at = '2026-11-20T14:00:00.000Z' WHERE id = 1").run();

    const oooMatch = matchInboundCandidate(
      db,
      {
        uid: 303,
        messageId: '<ooo-1@stripe.com>',
        fromEmail: 'priya@stripe.com',
        subject: 'Automatic reply: Out of office until Dec 5',
        inReplyTo: '<ooo-orig@gmail.com>',
        references: [],
        autoSubmitted: 'auto-replied',
        xAutoReply: null,
        xAutoResponseSuppress: null,
        xFailedRecipients: [],
        receivedAt: '2026-11-20T14:02:00.000Z',
      },
      'me@gmail.com'
    );

    expect(oooMatch.classification).toBe('auto_reply');

    recordInboundMessage(db, {
      contactId: 1,
      emailsSentId: row.id,
      messageId: '<ooo-1@stripe.com>',
      fromEmail: 'priya@stripe.com',
      classification: 'auto_reply',
      receivedAt: '2026-11-20T14:02:00.000Z',
      oooSnoozeUntil: '2026-12-06T00:00:00.000Z',
    });

    // While snoozed (Dec 2): skipped
    const duringSnooze = selectFollowupCandidates(db, cfg, {
      ignoreWindow: true,
      now: new Date('2026-12-02T14:00:00.000Z'),
    });
    expect(duringSnooze.selected).toHaveLength(0);
    expect(duringSnooze.skipped[0]?.reason).toBe('snoozed_ooo');

    // After snooze expires (Dec 7): eligible for follow-up!
    const afterSnooze = selectFollowupCandidates(db, cfg, {
      ignoreWindow: true,
      now: new Date('2026-12-07T14:00:00.000Z'),
    });
    expect(afterSnooze.selected).toHaveLength(1);
    db.close();
  });
});
