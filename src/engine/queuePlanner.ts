import type { DatabaseSync } from 'node:sqlite';
import { countEmailsSentSince, getCompanySendState, type ContactWithCompany } from '../db.js';
import type { AppConfig } from '../schemas/config.js';
import { getStartOfDayUtcIso, isWithinSendWindow } from '../utils/time.js';

export type SkipReason =
  | 'daily_limit_reached'
  | 'outside_recipient_window'
  | 'company_max_active'
  | 'company_cooldown'
  | 'missing_note';

export interface SkippedCandidate {
  contact: ContactWithCompany;
  reason: SkipReason;
  detail: string;
}

export interface QueuePlanResult {
  selected: ContactWithCompany[];
  skipped: SkippedCandidate[];
  sentToday: number;
  dailyMax: number;
  remainingDailyQuota: number;
}

export function selectSendCandidates(
  db: DatabaseSync,
  config: AppConfig,
  options: { limit?: number; ignoreWindow?: boolean; now?: Date } = {}
): QueuePlanResult {
  const now = options.now ?? new Date();
  const startOfTodayUtc = getStartOfDayUtcIso(config.limits.dailyCapTimezone, now);
  const sentToday = countEmailsSentSince(db, startOfTodayUtc);
  const remainingDailyQuota = Math.max(0, config.limits.dailyMax - sentToday);

  const candidates = db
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
       WHERE c.status = 'new'
         AND c.do_not_contact = 0
         AND co.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM emails_sent e
           WHERE e.contact_id = c.id AND e.step = 0 AND e.status IN ('sending', 'sent')
         )
       ORDER BY c.priority DESC, c.id ASC`
    )
    .all() as unknown as ContactWithCompany[];

  const maxToSelect = options.limit !== undefined ? Math.min(options.limit, remainingDailyQuota) : remainingDailyQuota;

  const selected: ContactWithCompany[] = [];
  const skipped: SkippedCandidate[] = [];

  // Track projected company state across the current batch so we don't blast multiple people at the same company at once.
  const companyCache = new Map<number, { activeContacts: number; lastSentMs: number | null }>();

  for (const contact of candidates) {
    if (!contact.note || contact.note.trim().length < 5) {
      skipped.push({
        contact,
        reason: 'missing_note',
        detail: 'Personalized note is missing or too short',
      });
      continue;
    }

    if (selected.length >= maxToSelect) {
      if (remainingDailyQuota === 0) {
        skipped.push({
          contact,
          reason: 'daily_limit_reached',
          detail: `Daily limit (${config.limits.dailyMax}) reached`,
        });
      }
      continue;
    }

    const recipientTz = contact.timezone ?? config.window.defaultRecipientTimezone;
    if (!options.ignoreWindow && !isWithinSendWindow(recipientTz, config.window, now)) {
      skipped.push({
        contact,
        reason: 'outside_recipient_window',
        detail: `Outside ${config.window.startHour}:00-${config.window.endHour}:00 (${config.window.days.join(',')}) in ${recipientTz}`,
      });
      continue;
    }

    let coState = companyCache.get(contact.company_id);
    if (!coState) {
      const dbState = getCompanySendState(db, contact.company_id);
      coState = {
        activeContacts: dbState.activeContacts,
        lastSentMs: dbState.lastSentAt ? Date.parse(dbState.lastSentAt) : null,
      };
      companyCache.set(contact.company_id, coState);
    }

    const maxActive = Math.min(contact.company_max_active, config.limits.maxActivePerCompany);
    if (coState.activeContacts >= maxActive) {
      skipped.push({
        contact,
        reason: 'company_max_active',
        detail: `${contact.company_name} already has ${coState.activeContacts}/${maxActive} active contact(s)`,
      });
      continue;
    }

    const cooldownDays = Math.max(contact.company_cooldown_days, config.limits.companyCooldownDays);
    if (coState.lastSentMs !== null && cooldownDays > 0) {
      const cooldownMs = cooldownDays * 24 * 60 * 60 * 1000;
      const elapsedMs = now.getTime() - coState.lastSentMs;
      if (elapsedMs < cooldownMs) {
        const daysLeft = ((cooldownMs - elapsedMs) / (24 * 60 * 60 * 1000)).toFixed(1);
        skipped.push({
          contact,
          reason: 'company_cooldown',
          detail: `${contact.company_name} in cooldown (${daysLeft}d remaining of ${cooldownDays}d)`,
        });
        continue;
      }
    }

    selected.push(contact);
    coState.activeContacts += 1;
    coState.lastSentMs = now.getTime();
  }

  return {
    selected,
    skipped,
    sentToday,
    dailyMax: config.limits.dailyMax,
    remainingDailyQuota,
  };
}
