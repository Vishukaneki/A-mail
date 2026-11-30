import type { DatabaseSync } from 'node:sqlite';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
  findSentEmailByMessageId,
  recordInboundMessage,
  type ContactRow,
  type ReplyClassification,
} from '../db.js';
import type { GmailEnv } from '../schemas/env.js';

export interface InboundHeadersCandidate {
  uid: number;
  messageId: string;
  fromEmail: string;
  subject: string;
  inReplyTo: string | null;
  references: string[];
  autoSubmitted: string | null;
  xAutoReply: string | null;
  xAutoResponseSuppress: string | null;
  xFailedRecipients: string[];
  receivedAt: string;
}

export interface InboundMatchResult {
  matched: boolean;
  contactId?: number;
  emailsSentId?: number | null;
  classification?: ReplyClassification;
  needsBodyForBounceLookup?: boolean;
}

export interface SyncReport {
  scanned: number;
  newReplies: number;
  newBounces: number;
  newAutoReplies: number;
  matchedContacts: Array<{ email: string; classification: ReplyClassification; subject: string }>;
}

const BOUNCE_SENDER_RE = /\b(mailer-daemon|postmaster)\b/i;
const BOUNCE_SUBJECT_RE = /\b(delivery status notification|undeliverable|mail delivery failed|returned mail|delivery failure)\b/i;
const OOO_SUBJECT_RE = /\b(out of office|automatic reply|auto-reply|autoreply|away from (?:the )?office|on vacation)\b/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function parseHeaderMap(rawHeaders?: Buffer): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!rawHeaders) return map;

  const unfolded = rawHeaders.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    const arr = map.get(key) ?? [];
    arr.push(val);
    map.set(key, arr);
  }
  return map;
}

export function extractMessageIds(headerValue: string | null | undefined): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/<[^>]+>/g);
  if (matches && matches.length > 0) {
    return matches.map((m) => m.trim());
  }
  return headerValue
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function extractBounceRecipientFromText(text: string, ownEmail: string): string[] {
  const results = new Set<string>();
  const finalRecipientRe = /Final-Recipient:\s*rfc822;\s*([^\s<>]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = finalRecipientRe.exec(text)) !== null) {
    const addr = m[1]?.trim().toLowerCase();
    if (addr && addr !== ownEmail.toLowerCase()) results.add(addr);
  }

  const allEmails = text.match(EMAIL_RE) ?? [];
  for (const raw of allEmails) {
    const addr = raw.trim().toLowerCase();
    if (
      addr !== ownEmail.toLowerCase() &&
      !BOUNCE_SENDER_RE.test(addr) &&
      !addr.endsWith('googlemail.com') &&
      !addr.endsWith('google.com')
    ) {
      results.add(addr);
    }
  }
  return Array.from(results);
}

export function isBounceMessage(fromEmail: string, subject: string, failedRecipients: string[]): boolean {
  if (failedRecipients.length > 0) return true;
  if (BOUNCE_SENDER_RE.test(fromEmail)) return true;
  if (BOUNCE_SUBJECT_RE.test(subject)) return true;
  return false;
}

export function isAutoReplyMessage(candidate: {
  subject: string;
  autoSubmitted: string | null;
  xAutoReply: string | null;
  xAutoResponseSuppress: string | null;
}): boolean {
  if (candidate.autoSubmitted && candidate.autoSubmitted.toLowerCase() !== 'no') {
    return true;
  }
  if (candidate.xAutoReply) {
    return true;
  }
  if (candidate.xAutoResponseSuppress && /oof|autoreply/i.test(candidate.xAutoResponseSuppress)) {
    return true;
  }
  return OOO_SUBJECT_RE.test(candidate.subject);
}

function findContactByAnyEmail(db: DatabaseSync, emails: string[]): ContactRow | undefined {
  const stmt = db.prepare('SELECT * FROM contacts WHERE email = ?');
  for (const addr of emails) {
    const row = stmt.get(addr.trim().toLowerCase()) as unknown as ContactRow | undefined;
    if (row) return row;
  }
  return undefined;
}

function findContactWithSentHistoryByEmail(db: DatabaseSync, email: string): ContactRow | undefined {
  return db
    .prepare(
      `SELECT c.*
       FROM contacts c
       WHERE c.email = ?
         AND EXISTS (SELECT 1 FROM emails_sent e WHERE e.contact_id = c.id AND e.status = 'sent')`
    )
    .get(email.trim().toLowerCase()) as unknown as ContactRow | undefined;
}

export function matchInboundCandidate(
  db: DatabaseSync,
  candidate: InboundHeadersCandidate,
  ownEmail: string
): InboundMatchResult {
  const ownLower = ownEmail.trim().toLowerCase();
  const fromLower = candidate.fromEmail.trim().toLowerCase();

  // Check if bounce first (bounces may come from mailer-daemon with X-Failed-Recipients or References)
  const looksBounce = isBounceMessage(fromLower, candidate.subject, candidate.xFailedRecipients);

  // 1) Try thread-header match against emails_sent.message_id
  const threadIds = [candidate.inReplyTo, ...candidate.references].filter((v): v is string => Boolean(v));
  for (const refId of threadIds) {
    const sentRow = findSentEmailByMessageId(db, refId);
    if (sentRow) {
      if (looksBounce) {
        return { matched: true, contactId: sentRow.contact_id, emailsSentId: sentRow.id, classification: 'bounce' };
      }
      if (fromLower === ownLower) {
        return { matched: false };
      }
      const classification: ReplyClassification = isAutoReplyMessage(candidate) ? 'auto_reply' : 'reply';
      return { matched: true, contactId: sentRow.contact_id, emailsSentId: sentRow.id, classification };
    }
  }

  // 2) Bounce without matching thread ID: try X-Failed-Recipients, else flag for DSN body lookup
  if (looksBounce) {
    if (candidate.xFailedRecipients.length > 0) {
      const contact = findContactByAnyEmail(db, candidate.xFailedRecipients);
      if (contact) {
        return { matched: true, contactId: contact.id, emailsSentId: null, classification: 'bounce' };
      }
    }
    return { matched: false, needsBodyForBounceLookup: true };
  }

  if (fromLower === ownLower) {
    return { matched: false };
  }

  // 3) Fallback sender email match (only for contacts we actually emailed)
  const contactBySender = findContactWithSentHistoryByEmail(db, fromLower);
  if (contactBySender) {
    const classification: ReplyClassification = isAutoReplyMessage(candidate) ? 'auto_reply' : 'reply';
    return { matched: true, contactId: contactBySender.id, emailsSentId: null, classification };
  }

  return { matched: false };
}

export function createGmailImapClient(env: GmailEnv): ImapFlow {
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: {
      user: env.GMAIL_USER,
      pass: env.GMAIL_APP_PASSWORD,
    },
    logger: false,
  });
}

export async function verifyGmailImap(env: GmailEnv): Promise<void> {
  const client = createGmailImapClient(env);
  await client.connect();
  await client.logout();
}

export async function syncGmailReplies(
  db: DatabaseSync,
  env: GmailEnv,
  options: { lookbackDays: number; oooSnoozeDays: number }
): Promise<SyncReport> {
  const client = createGmailImapClient(env);
  const report: SyncReport = {
    scanned: 0,
    newReplies: 0,
    newBounces: 0,
    newAutoReplies: 0,
    matchedContacts: [],
  };

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');

  try {
    const sinceDate = new Date(Date.now() - options.lookbackDays * 24 * 60 * 60 * 1000);
    const uids = await client.search({ since: sinceDate }, { uid: true });
    if (!uids || uids.length === 0) {
      return report;
    }

    report.scanned = uids.length;

    const headerQuery = {
      uid: true,
      envelope: true,
      headers: [
        'message-id',
        'in-reply-to',
        'references',
        'auto-submitted',
        'x-autoreply',
        'x-auto-response-suppress',
        'x-failed-recipients',
      ],
    };

    const candidates: InboundHeadersCandidate[] = [];
    for await (const msg of client.fetch(uids, headerQuery, { uid: true })) {
      const hMap = parseHeaderMap(msg.headers);
      const envelopeMsgId = msg.envelope?.messageId?.trim();
      const hdrMsgId = hMap.get('message-id')?.[0]?.trim();
      const messageId = envelopeMsgId || hdrMsgId || `<imap-uid-${msg.uid}@amail.local>`;
      const fromEmail = msg.envelope?.from?.[0]?.address?.trim().toLowerCase() ?? '';
      if (!fromEmail) continue;

      const inReplyToIds = extractMessageIds(msg.envelope?.inReplyTo ?? hMap.get('in-reply-to')?.[0]);
      const referenceIds = extractMessageIds(hMap.get('references')?.join(' '));
      const failedRecipients = (hMap.get('x-failed-recipients') ?? [])
        .flatMap((v) => v.split(','))
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean);

      candidates.push({
        uid: msg.uid,
        messageId,
        fromEmail,
        subject: msg.envelope?.subject ?? '',
        inReplyTo: inReplyToIds[0] ?? null,
        references: referenceIds,
        autoSubmitted: hMap.get('auto-submitted')?.[0] ?? null,
        xAutoReply: hMap.get('x-autoreply')?.[0] ?? null,
        xAutoResponseSuppress: hMap.get('x-auto-response-suppress')?.[0] ?? null,
        xFailedRecipients: failedRecipients,
        receivedAt: (msg.envelope?.date ? new Date(msg.envelope.date) : new Date()).toISOString(),
      });
    }

    for (const candidate of candidates) {
      let match = matchInboundCandidate(db, candidate, env.GMAIL_USER);
      let snippet: string | null = null;

      if (!match.matched && match.needsBodyForBounceLookup) {
        const fullMsg = await client.fetchOne(String(candidate.uid), { source: true }, { uid: true });
        if (fullMsg && fullMsg.source) {
          const parsed = await simpleParser(fullMsg.source);
          const rawText = `${parsed.text ?? ''}\n${fullMsg.source.toString('utf8')}`;
          const extractedEmails = extractBounceRecipientFromText(rawText, env.GMAIL_USER);
          const bouncedContact = findContactByAnyEmail(db, extractedEmails);
          if (bouncedContact) {
            match = {
              matched: true,
              contactId: bouncedContact.id,
              emailsSentId: null,
              classification: 'bounce',
            };
            snippet = (parsed.text ?? candidate.subject).replace(/\s+/g, ' ').trim().slice(0, 280);
          }
        }
      }

      if (!match.matched || !match.contactId || !match.classification) {
        continue;
      }

      if (snippet === null) {
        const fullMsg = await client.fetchOne(String(candidate.uid), { source: true }, { uid: true });
        if (fullMsg && fullMsg.source) {
          const parsed = await simpleParser(fullMsg.source);
          snippet = (parsed.text ?? candidate.subject).replace(/\s+/g, ' ').trim().slice(0, 280);
        }
      }

      const oooSnoozeUntil =
        match.classification === 'auto_reply'
          ? new Date(Date.now() + options.oooSnoozeDays * 24 * 60 * 60 * 1000).toISOString()
          : null;

      const { created } = recordInboundMessage(db, {
        contactId: match.contactId,
        emailsSentId: match.emailsSentId ?? null,
        messageId: candidate.messageId,
        inReplyTo: candidate.inReplyTo,
        fromEmail: candidate.fromEmail,
        subject: candidate.subject,
        snippet,
        classification: match.classification,
        receivedAt: candidate.receivedAt,
        oooSnoozeUntil,
      });

      if (!created) continue;

      const contact = db.prepare('SELECT email FROM contacts WHERE id = ?').get(match.contactId) as
        | { email: string }
        | undefined;
      const contactEmail = contact?.email ?? candidate.fromEmail;

      if (match.classification === 'reply') report.newReplies += 1;
      if (match.classification === 'bounce') report.newBounces += 1;
      if (match.classification === 'auto_reply') report.newAutoReplies += 1;

      report.matchedContacts.push({
        email: contactEmail,
        classification: match.classification,
        subject: candidate.subject,
      });
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }

  return report;
}
