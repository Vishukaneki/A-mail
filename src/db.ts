import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  extractCorporateDomain,
  extractFirstName,
  normalizeCompanyName,
  type ContactImportItem,
} from './schemas/contactImport.js';

export type CompanyStatus = 'active' | 'paused' | 'referred' | 'exhausted';
export type ContactStatus =
  | 'new'
  | 'contacted'
  | 'followup_1_sent'
  | 'followup_2_sent'
  | 'replied'
  | 'bounced'
  | 'opted_out'
  | 'paused';
export type ContactOutcome = 'none' | 'referred' | 'coffee_chat' | 'declined';
export type EmailSendStatus = 'sending' | 'sent' | 'failed';
export type ReplyClassification = 'reply' | 'bounce' | 'auto_reply';

export interface CompanyRow {
  id: number;
  name: string;
  normalized_name: string;
  domain: string | null;
  status: CompanyStatus;
  max_active_contacts: number;
  cooldown_days: number;
  created_at: string;
  updated_at: string;
}

export interface ContactRow {
  id: number;
  company_id: number;
  full_name: string;
  first_name: string;
  email: string;
  contact_title: string | null;
  linkedin_url: string | null;
  timezone: string | null;
  source: string | null;
  target_role: string;
  job_url: string;
  note: string;
  template_name: string;
  resume_version: string | null;
  priority: number;
  status: ContactStatus;
  outcome: ContactOutcome;
  do_not_contact: number;
  snooze_until: string | null;
  last_contacted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactWithCompany extends ContactRow {
  company_name: string;
  company_status: CompanyStatus;
  company_domain: string | null;
  company_max_active: number;
  company_cooldown_days: number;
}

export interface EmailSentRow {
  id: number;
  contact_id: number;
  company_id: number;
  step: number;
  subject: string;
  body_text: string;
  message_id: string | null;
  in_reply_to: string | null;
  references_header: string | null;
  provider_response: string | null;
  status: EmailSendStatus;
  error_message: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface StuckSendingEmail extends EmailSentRow {
  contact_email: string;
  contact_name: string;
  company_name: string;
}

export interface ReplyRow {
  id: number;
  contact_id: number;
  emails_sent_id: number | null;
  message_id: string;
  in_reply_to: string | null;
  from_email: string;
  subject: string | null;
  snippet: string | null;
  classification: ReplyClassification;
  received_at: string;
  synced_at: string;
}

export interface ReplyWithDetails extends ReplyRow {
  contact_name: string;
  contact_email: string;
  contact_status: ContactStatus;
  contact_outcome: ContactOutcome;
  company_name: string;
}

export interface ImportReport {
  imported: number;
  skippedExisting: number;
  companiesCreated: number;
  importedEmails: string[];
  skippedEmails: string[];
}

export interface StatsSummary {
  companiesTotal: number;
  companiesReferred: number;
  contactsTotal: number;
  byStatus: Record<string, number>;
  sentToday: number;
  totalSent: number;
  repliesCount: number;
  bouncesCount: number;
  referralsCount: number;
  stuckSendingCount: number;
}

const SCHEMA_VERSION = 1;

const SCHEMA_V1_SQL = `
  CREATE TABLE IF NOT EXISTS companies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,
    domain TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'referred', 'exhausted')),
    max_active_contacts INTEGER NOT NULL DEFAULT 2 CHECK (max_active_contacts >= 1),
    cooldown_days INTEGER NOT NULL DEFAULT 7 CHECK (cooldown_days >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_domain_unique
    ON companies(domain) WHERE domain IS NOT NULL;

  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    full_name TEXT NOT NULL,
    first_name TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    contact_title TEXT,
    linkedin_url TEXT,
    timezone TEXT,
    source TEXT,
    target_role TEXT NOT NULL,
    job_url TEXT NOT NULL,
    note TEXT NOT NULL,
    template_name TEXT NOT NULL DEFAULT 'referral-default',
    resume_version TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'new' CHECK (
      status IN (
        'new',
        'contacted',
        'followup_1_sent',
        'followup_2_sent',
        'replied',
        'bounced',
        'opted_out',
        'paused'
      )
    ),
    outcome TEXT NOT NULL DEFAULT 'none' CHECK (
      outcome IN ('none', 'referred', 'coffee_chat', 'declined')
    ),
    do_not_contact INTEGER NOT NULL DEFAULT 0 CHECK (do_not_contact IN (0, 1)),
    snooze_until TEXT,
    last_contacted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_contacts_company_status ON contacts(company_id, status);
  CREATE INDEX IF NOT EXISTS idx_contacts_status ON contacts(status);

  CREATE TABLE IF NOT EXISTS emails_sent (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    step INTEGER NOT NULL CHECK (step >= 0),
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    message_id TEXT UNIQUE,
    in_reply_to TEXT,
    references_header TEXT,
    provider_response TEXT,
    status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
    error_message TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_sent_unique_step
    ON emails_sent(contact_id, step) WHERE status IN ('sending', 'sent');

  CREATE INDEX IF NOT EXISTS idx_emails_sent_sent_at ON emails_sent(sent_at);
  CREATE INDEX IF NOT EXISTS idx_emails_sent_company ON emails_sent(company_id, status, sent_at);

  CREATE TABLE IF NOT EXISTS replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    emails_sent_id INTEGER REFERENCES emails_sent(id) ON DELETE SET NULL,
    message_id TEXT NOT NULL UNIQUE,
    in_reply_to TEXT,
    from_email TEXT NOT NULL,
    subject TEXT,
    snippet TEXT,
    classification TEXT NOT NULL CHECK (classification IN ('reply', 'bounce', 'auto_reply')),
    received_at TEXT NOT NULL,
    synced_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_replies_contact ON replies(contact_id);
`;

export function nowUtcIso(): string {
  return new Date().toISOString();
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw err;
  }
}

export function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    timeout: 5000,
    enableForeignKeyConstraints: true,
  });

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const currentVersion = versionRow?.user_version ?? 0;

  if (currentVersion === 0) {
    withTransaction(db, () => {
      db.exec(SCHEMA_V1_SQL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  } else if (currentVersion > SCHEMA_VERSION) {
    throw new Error(`Database schema version (${currentVersion}) is newer than supported (${SCHEMA_VERSION}).`);
  }

  return db;
}

export async function backupDb(db: DatabaseSync, destPath: string): Promise<number> {
  const resolved = path.resolve(destPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  return backup(db, resolved);
}

function findOrCreateCompany(
  db: DatabaseSync,
  companyName: string,
  email: string,
  defaults: { maxActivePerCompany: number; companyCooldownDays: number }
): { company: CompanyRow; created: boolean } {
  const domain = extractCorporateDomain(email);
  const normalized = normalizeCompanyName(companyName);

  if (domain) {
    const byDomain = db.prepare('SELECT * FROM companies WHERE domain = ?').get(domain) as CompanyRow | undefined;
    if (byDomain) return { company: byDomain, created: false };
  }

  const byName = db
    .prepare('SELECT * FROM companies WHERE normalized_name = ?')
    .get(normalized) as CompanyRow | undefined;

  if (byName) {
    if (domain && !byName.domain) {
      db.prepare('UPDATE companies SET domain = ?, updated_at = ? WHERE id = ?').run(domain, nowUtcIso(), byName.id);
      return {
        company: db.prepare('SELECT * FROM companies WHERE id = ?').get(byName.id) as unknown as CompanyRow,
        created: false,
      };
    }
    return { company: byName, created: false };
  }

  const now = nowUtcIso();
  const res = db
    .prepare(
      `INSERT INTO companies (name, normalized_name, domain, status, max_active_contacts, cooldown_days, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`
    )
    .run(
      companyName.trim(),
      normalized,
      domain,
      defaults.maxActivePerCompany,
      defaults.companyCooldownDays,
      now,
      now
    );

  const created = db
    .prepare('SELECT * FROM companies WHERE id = ?')
    .get(Number(res.lastInsertRowid)) as unknown as CompanyRow;
  return { company: created, created: true };
}

export function importContactsBatch(
  db: DatabaseSync,
  items: ContactImportItem[],
  source: string,
  defaults: { maxActivePerCompany: number; companyCooldownDays: number } = {
    maxActivePerCompany: 2,
    companyCooldownDays: 7,
  }
): ImportReport {
  return withTransaction(db, () => {
    let imported = 0;
    let skippedExisting = 0;
    let companiesCreated = 0;
    const importedEmails: string[] = [];
    const skippedEmails: string[] = [];

    const findContactStmt = db.prepare('SELECT id FROM contacts WHERE email = ?');
    const insertContactStmt = db.prepare(`
      INSERT INTO contacts (
        company_id, full_name, first_name, email, contact_title, linkedin_url, timezone, source,
        target_role, job_url, note, template_name, resume_version, priority,
        status, outcome, do_not_contact, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'none', 0, ?, ?)
    `);

    for (const item of items) {
      const existing = findContactStmt.get(item.email);
      if (existing) {
        skippedExisting++;
        skippedEmails.push(item.email);
        continue;
      }

      const { company, created } = findOrCreateCompany(db, item.company, item.email, defaults);
      if (created) companiesCreated++;

      const now = nowUtcIso();
      insertContactStmt.run(
        company.id,
        item.name,
        extractFirstName(item.name),
        item.email,
        item.contactTitle ?? null,
        item.linkedinUrl ?? null,
        item.timezone ?? null,
        source,
        item.role,
        item.jobUrl,
        item.note,
        item.template,
        item.resumeVersion ?? null,
        item.priority,
        now,
        now
      );

      imported++;
      importedEmails.push(item.email);
    }

    return {
      imported,
      skippedExisting,
      companiesCreated,
      importedEmails,
      skippedEmails,
    };
  });
}

export function listContacts(
  db: DatabaseSync,
  filters: { status?: string; company?: string } = {}
): ContactWithCompany[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.status) {
    conditions.push('c.status = ?');
    params.push(filters.status);
  }
  if (filters.company) {
    conditions.push('(LOWER(co.name) LIKE ? OR LOWER(co.normalized_name) LIKE ?)');
    const pattern = `%${filters.company.trim().toLowerCase()}%`;
    params.push(pattern, pattern);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  return db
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
       ${whereClause}
       ORDER BY co.name ASC, c.priority DESC, c.id ASC`
    )
    .all(...params) as unknown as ContactWithCompany[];
}

export function findContactByIdOrEmail(db: DatabaseSync, idOrEmail: string): ContactWithCompany | undefined {
  const trimmed = idOrEmail.trim();
  const num = Number(trimmed);
  const byId = Number.isInteger(num) && num > 0 && String(num) === trimmed;

  const row = db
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
       WHERE ${byId ? 'c.id = ?' : 'c.email = ?'}`
    )
    .get(byId ? num : trimmed.toLowerCase());

  return row as unknown as ContactWithCompany | undefined;
}

export function findStuckSendingEmails(db: DatabaseSync): StuckSendingEmail[] {
  return db
    .prepare(
      `SELECT
         e.*,
         c.email AS contact_email,
         c.full_name AS contact_name,
         co.name AS company_name
       FROM emails_sent e
       JOIN contacts c ON c.id = e.contact_id
       JOIN companies co ON co.id = e.company_id
       WHERE e.status = 'sending'
       ORDER BY e.created_at ASC`
    )
    .all() as unknown as StuckSendingEmail[];
}

export function resolveStuckEmail(
  db: DatabaseSync,
  emailId: number,
  resolution: 'sent' | 'failed',
  options: { messageId?: string; reason?: string } = {}
): void {
  withTransaction(db, () => {
    const email = db.prepare('SELECT * FROM emails_sent WHERE id = ?').get(emailId) as unknown as EmailSentRow | undefined;
    if (!email) throw new Error(`Email record #${emailId} not found.`);
    if (email.status !== 'sending') {
      throw new Error(`Email record #${emailId} has status "${email.status}", expected "sending".`);
    }

    const now = nowUtcIso();
    if (resolution === 'sent') {
      const msgId = options.messageId?.trim() || `<manual-resolved-${email.id}-${Date.now()}@amail.local>`;
      db.prepare(
        `UPDATE emails_sent
         SET status = 'sent', message_id = ?, provider_response = 'manually_resolved', sent_at = ?
         WHERE id = ?`
      ).run(msgId, now, email.id);

      const nextStatus: ContactStatus =
        email.step === 0 ? 'contacted' : email.step === 1 ? 'followup_1_sent' : 'followup_2_sent';
      db.prepare(
        `UPDATE contacts
         SET status = ?, last_contacted_at = ?, updated_at = ?
         WHERE id = ? AND status NOT IN ('replied', 'bounced', 'opted_out')`
      ).run(nextStatus, now, now, email.contact_id);
    } else {
      db.prepare(
        `UPDATE emails_sent
         SET status = 'failed', error_message = ?
         WHERE id = ?`
      ).run(options.reason ?? 'Manually marked failed after crash recovery', email.id);
    }
  });
}

export function countEmailsSentSince(db: DatabaseSync, sinceUtcIso: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM emails_sent WHERE status = 'sent' AND sent_at >= ?`)
    .get(sinceUtcIso) as { cnt: number };
  return row.cnt;
}

export function getCompanySendState(
  db: DatabaseSync,
  companyId: number
): { activeContacts: number; lastSentAt: string | null } {
  const activeRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM contacts
       WHERE company_id = ?
         AND status IN ('contacted', 'followup_1_sent', 'followup_2_sent')`
    )
    .get(companyId) as { cnt: number };

  const lastRow = db
    .prepare(
      `SELECT MAX(sent_at) AS last_sent
       FROM emails_sent
       WHERE company_id = ? AND status = 'sent'`
    )
    .get(companyId) as { last_sent: string | null };

  return {
    activeContacts: activeRow.cnt,
    lastSentAt: lastRow.last_sent ?? null,
  };
}

export function beginEmailSend(
  db: DatabaseSync,
  input: {
    contactId: number;
    companyId: number;
    step: number;
    subject: string;
    bodyText: string;
    inReplyTo?: string | null;
    referencesHeader?: string | null;
  }
): EmailSentRow {
  const now = nowUtcIso();
  const res = db
    .prepare(
      `INSERT INTO emails_sent (
         contact_id, company_id, step, subject, body_text, in_reply_to, references_header, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', ?)`
    )
    .run(
      input.contactId,
      input.companyId,
      input.step,
      input.subject,
      input.bodyText,
      input.inReplyTo ?? null,
      input.referencesHeader ?? null,
      now
    );

  return db
    .prepare('SELECT * FROM emails_sent WHERE id = ?')
    .get(Number(res.lastInsertRowid)) as unknown as EmailSentRow;
}

export function markEmailSent(
  db: DatabaseSync,
  emailId: number,
  messageId: string,
  providerResponse?: string
): void {
  withTransaction(db, () => {
    const email = db.prepare('SELECT * FROM emails_sent WHERE id = ?').get(emailId) as unknown as EmailSentRow | undefined;
    if (!email) throw new Error(`emails_sent #${emailId} not found`);

    const now = nowUtcIso();
    db.prepare(
      `UPDATE emails_sent
       SET status = 'sent', message_id = ?, provider_response = ?, sent_at = ?
       WHERE id = ?`
    ).run(messageId.trim(), providerResponse ?? null, now, emailId);

    const nextContactStatus: ContactStatus =
      email.step === 0 ? 'contacted' : email.step === 1 ? 'followup_1_sent' : 'followup_2_sent';

    db.prepare(
      `UPDATE contacts
       SET status = ?, last_contacted_at = ?, snooze_until = NULL, updated_at = ?
       WHERE id = ?`
    ).run(nextContactStatus, now, now, email.contact_id);
  });
}

export function markEmailFailed(db: DatabaseSync, emailId: number, errorMessage: string): void {
  db.prepare(`UPDATE emails_sent SET status = 'failed', error_message = ? WHERE id = ?`).run(errorMessage, emailId);
}

export function getSentEmailsForContact(db: DatabaseSync, contactId: number): EmailSentRow[] {
  return db
    .prepare(`SELECT * FROM emails_sent WHERE contact_id = ? AND status = 'sent' ORDER BY step ASC, id ASC`)
    .all(contactId) as unknown as EmailSentRow[];
}

export function findSentEmailByMessageId(db: DatabaseSync, messageId: string): EmailSentRow | undefined {
  return db
    .prepare(`SELECT * FROM emails_sent WHERE message_id = ? AND status = 'sent'`)
    .get(messageId.trim()) as unknown as EmailSentRow | undefined;
}

export function recordInboundMessage(
  db: DatabaseSync,
  input: {
    contactId: number;
    emailsSentId?: number | null;
    messageId: string;
    inReplyTo?: string | null;
    fromEmail: string;
    subject?: string | null;
    snippet?: string | null;
    classification: ReplyClassification;
    receivedAt: string;
    oooSnoozeUntil?: string | null;
  }
): { created: boolean } {
  return withTransaction(db, () => {
    const existing = db.prepare('SELECT id FROM replies WHERE message_id = ?').get(input.messageId);
    if (existing) return { created: false };

    const now = nowUtcIso();
    db.prepare(
      `INSERT INTO replies (
         contact_id, emails_sent_id, message_id, in_reply_to, from_email, subject, snippet, classification, received_at, synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.contactId,
      input.emailsSentId ?? null,
      input.messageId,
      input.inReplyTo ?? null,
      input.fromEmail.toLowerCase(),
      input.subject ?? null,
      input.snippet ?? null,
      input.classification,
      input.receivedAt,
      now
    );

    if (input.classification === 'reply') {
      db.prepare(`UPDATE contacts SET status = 'replied', updated_at = ? WHERE id = ?`).run(now, input.contactId);
    } else if (input.classification === 'bounce') {
      db.prepare(`UPDATE contacts SET status = 'bounced', do_not_contact = 1, updated_at = ? WHERE id = ?`).run(
        now,
        input.contactId
      );
    } else if (input.classification === 'auto_reply' && input.oooSnoozeUntil) {
      db.prepare(`UPDATE contacts SET snooze_until = ?, updated_at = ? WHERE id = ?`).run(
        input.oooSnoozeUntil,
        now,
        input.contactId
      );
    }

    return { created: true };
  });
}

export function markContactOutcome(
  db: DatabaseSync,
  contactId: number,
  outcome: 'referred' | 'coffee_chat' | 'declined' | 'opted_out'
): { pausedPeers: number } {
  return withTransaction(db, () => {
    const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId) as unknown as ContactRow | undefined;
    if (!contact) throw new Error(`Contact #${contactId} not found.`);

    const now = nowUtcIso();
    let pausedPeers = 0;

    if (outcome === 'opted_out') {
      db.prepare(`UPDATE contacts SET status = 'opted_out', do_not_contact = 1, updated_at = ? WHERE id = ?`).run(
        now,
        contactId
      );
      return { pausedPeers: 0 };
    }

    db.prepare(
      `UPDATE contacts
       SET outcome = ?,
           status = CASE WHEN status IN ('new', 'contacted', 'followup_1_sent', 'followup_2_sent', 'paused') THEN 'replied' ELSE status END,
           updated_at = ?
       WHERE id = ?`
    ).run(outcome, now, contactId);

    if (outcome === 'referred') {
      db.prepare(`UPDATE companies SET status = 'referred', updated_at = ? WHERE id = ?`).run(now, contact.company_id);
      const res = db
        .prepare(`UPDATE contacts SET status = 'paused', updated_at = ? WHERE company_id = ? AND id != ? AND status = 'new'`)
        .run(now, contact.company_id, contactId);
      pausedPeers = Number(res.changes);
    }

    return { pausedPeers };
  });
}

export function getStatsSummary(db: DatabaseSync, startOfTodayUtcIso: string): StatsSummary {
  const coRow = db.prepare('SELECT COUNT(*) AS total FROM companies').get() as { total: number };
  const coRefRow = db.prepare("SELECT COUNT(*) AS cnt FROM companies WHERE status = 'referred'").get() as { cnt: number };

  const statusRows = db
    .prepare('SELECT status, COUNT(*) AS cnt FROM contacts GROUP BY status')
    .all() as Array<{ status: string; cnt: number }>;

  const byStatus: Record<string, number> = {};
  let contactsTotal = 0;
  for (const r of statusRows) {
    byStatus[r.status] = r.cnt;
    contactsTotal += r.cnt;
  }

  const sentToday = countEmailsSentSince(db, startOfTodayUtcIso);
  const totalSentRow = db.prepare("SELECT COUNT(*) AS cnt FROM emails_sent WHERE status = 'sent'").get() as { cnt: number };
  const repliesRow = db.prepare("SELECT COUNT(DISTINCT contact_id) AS cnt FROM replies WHERE classification = 'reply'").get() as {
    cnt: number;
  };
  const bouncesRow = db.prepare("SELECT COUNT(*) AS cnt FROM contacts WHERE status = 'bounced'").get() as { cnt: number };
  const refRow = db.prepare("SELECT COUNT(*) AS cnt FROM contacts WHERE outcome = 'referred'").get() as { cnt: number };
  const stuckRow = db.prepare("SELECT COUNT(*) AS cnt FROM emails_sent WHERE status = 'sending'").get() as { cnt: number };

  return {
    companiesTotal: coRow.total,
    companiesReferred: coRefRow.cnt,
    contactsTotal,
    byStatus,
    sentToday,
    totalSent: totalSentRow.cnt,
    repliesCount: repliesRow.cnt,
    bouncesCount: bouncesRow.cnt,
    referralsCount: refRow.cnt,
    stuckSendingCount: stuckRow.cnt,
  };
}

export function listReplies(
  db: DatabaseSync,
  filters: { classification?: ReplyClassification; company?: string; contact?: string; limit?: number } = {}
): ReplyWithDetails[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.classification) {
    conditions.push('r.classification = ?');
    params.push(filters.classification);
  }
  if (filters.company) {
    conditions.push('(LOWER(co.name) LIKE ? OR LOWER(co.normalized_name) LIKE ?)');
    const pattern = `%${filters.company.trim().toLowerCase()}%`;
    params.push(pattern, pattern);
  }
  if (filters.contact) {
    conditions.push('(LOWER(c.email) LIKE ? OR LOWER(c.full_name) LIKE ?)');
    const pattern = `%${filters.contact.trim().toLowerCase()}%`;
    params.push(pattern, pattern);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters.limit ?? 50;
  params.push(limit);

  return db
    .prepare(
      `SELECT
         r.*,
         c.full_name AS contact_name,
         c.email AS contact_email,
         c.status AS contact_status,
         c.outcome AS contact_outcome,
         co.name AS company_name
       FROM replies r
       JOIN contacts c ON c.id = r.contact_id
       JOIN companies co ON co.id = c.company_id
       ${whereClause}
       ORDER BY r.received_at DESC, r.id DESC
       LIMIT ?`
    )
    .all(...params) as unknown as ReplyWithDetails[];
}
