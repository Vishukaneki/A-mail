import type { DatabaseSync } from 'node:sqlite';
import { countEmailsSentSince, getSentEmailsForContact, type ContactWithCompany } from '../db.js';
import type { AppConfig } from '../schemas/config.js';
import { addBusinessDays, getStartOfDayUtcIso, isWithinSendWindow } from '../utils/time.js';

export interface FollowupCandidate {
  contact: ContactWithCompany;
  nextStep: number;
  templateName: string;
  originalSubject: string;
  inReplyTo: string;
  references: string[];
}

export interface FollowupPlanResult {
  selected: FollowupCandidate[];
  skipped: Array<{ contact: ContactWithCompany; reason: string }>;
  sentToday: number;
  dailyMax: number;
  remainingDailyQuota: number;
}

function stripRePrefix(subject: string): string {
  return subject.replace(/^(re:\s*)+/i, '').trim();
}

export function selectFollowupCandidates(
  db: DatabaseSync,
  config: AppConfig,
  options: { limit?: number; ignoreWindow?: boolean; now?: Date } = {}
): FollowupPlanResult {
  const now = options.now ?? new Date();
  const startOfTodayUtc = getStartOfDayUtcIso(config.limits.dailyCapTimezone, now);
  const sentToday = countEmailsSentSince(db, startOfTodayUtc);
  const remainingDailyQuota = Math.max(0, config.limits.dailyMax - sentToday);

  if (config.followups.maxSteps <= 0) {
    return {
      selected: [],
      skipped: [],
      sentToday,
      dailyMax: config.limits.dailyMax,
      remainingDailyQuota,
    };
  }

  const eligibleStatuses = config.followups.maxSteps >= 2 ? "('contacted', 'followup_1_sent')" : "('contacted')";

  const contacts = db
    .prepare(
      `SELECT
         c.*,
         co.name AS company_name,
         co.status AS company_status,
         co.domain AS company_domain,
         co.max_active_contacts AS company_max_active,
         co.cooldown_days AS company_cooldown_days
       FROM contacts c
       JOIN companies co ON co.id = c.company_id
       WHERE c.status IN ${eligibleStatuses}
         AND c.do_not_contact = 0
         AND co.status = 'active'
       ORDER BY c.last_contacted_at ASC, c.id ASC`
    )
    .all() as unknown as ContactWithCompany[];

  const maxToSelect = options.limit !== undefined ? Math.min(options.limit, remainingDailyQuota) : remainingDailyQuota;
  const selected: FollowupCandidate[] = [];
  const skipped: Array<{ contact: ContactWithCompany; reason: string }> = [];

  for (const contact of contacts) {
    if (selected.length >= maxToSelect) {
      break;
    }

    if (contact.snooze_until && Date.parse(contact.snooze_until) > now.getTime()) {
      skipped.push({ contact, reason: 'snoozed_ooo' });
      continue;
    }

    const nextStep = contact.status === 'contacted' ? 1 : 2;
    if (nextStep > config.followups.maxSteps) {
      continue;
    }

    const hasInFlightOrSent = db
      .prepare("SELECT 1 FROM emails_sent WHERE contact_id = ? AND step = ? AND status IN ('sending', 'sent')")
      .get(contact.id, nextStep);
    if (hasInFlightOrSent) {
      skipped.push({ contact, reason: 'already_sent_or_stuck' });
      continue;
    }

    const sentHistory = getSentEmailsForContact(db, contact.id);
    const initialEmail = sentHistory.find((e) => e.step === 0);
    const prevEmail = sentHistory[sentHistory.length - 1];
    if (!initialEmail || !prevEmail || !prevEmail.sent_at || !prevEmail.message_id) {
      skipped.push({ contact, reason: 'missing_thread_history' });
      continue;
    }

    const recipientTz = contact.timezone ?? config.window.defaultRecipientTimezone;
    const delayBusinessDays =
      nextStep === 1 ? config.followups.step1DelayBusinessDays : config.followups.step2DelayBusinessDays;
    const dueAt = addBusinessDays(new Date(prevEmail.sent_at), delayBusinessDays, recipientTz);
    if (now.getTime() < dueAt.getTime()) {
      skipped.push({ contact, reason: 'not_due_yet' });
      continue;
    }

    if (!options.ignoreWindow && !isWithinSendWindow(recipientTz, config.window, now)) {
      skipped.push({ contact, reason: 'outside_recipient_window' });
      continue;
    }

    const references = sentHistory
      .map((e) => e.message_id)
      .filter((id): id is string => Boolean(id));

    selected.push({
      contact,
      nextStep,
      templateName: nextStep === 1 ? 'followup-1' : 'followup-2',
      originalSubject: stripRePrefix(initialEmail.subject),
      inReplyTo: prevEmail.message_id,
      references,
    });
  }

  return {
    selected,
    skipped,
    sentToday,
    dailyMax: config.limits.dailyMax,
    remainingDailyQuota,
  };
}
