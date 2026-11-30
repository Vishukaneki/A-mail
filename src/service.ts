import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  backupDb,
  findContactByIdOrEmail,
  findStuckSendingEmails,
  getStatsSummary,
  importContactsBatch,
  listContacts,
  listReplies,
  markContactOutcome,
  resolveStuckEmail,
  type ReplyClassification,
} from './db.js';
import { syncGmailReplies, verifyGmailImap, type SyncReport } from './email/imapSync.js';
import { createGmailTransporter, verifyGmailSmtp } from './email/mailer.js';
import { loadTemplate, renderEmailForContact } from './email/templateEngine.js';
import { selectFollowupCandidates } from './engine/followupPlanner.js';
import { selectSendCandidates } from './engine/queuePlanner.js';
import { executeSendBatch, type PreparedSendItem, type SendProgressEvent } from './engine/sendRunner.js';
import type { AppConfig } from './schemas/config.js';
import { validateContactImportBatch } from './schemas/contactImport.js';
import type { GmailEnv } from './schemas/env.js';
import { getStartOfDayUtcIso } from './utils/time.js';

export type JobKind = 'send' | 'followup';
export type JobState = 'running' | 'completed' | 'aborted' | 'failed';

export interface JobSnapshot {
  id: string;
  kind: JobKind;
  state: JobState;
  total: number;
  sent: number;
  failed: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  recentEvents: SendProgressEvent[];
}

export class AmailServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

export interface AmailServiceDeps {
  db: DatabaseSync;
  getConfig: () => AppConfig;
  getGmailEnv: () => GmailEnv;
  templatesDir?: string;
  syncFn?: (
    db: DatabaseSync,
    env: GmailEnv,
    options: { lookbackDays: number; oooSnoozeDays: number }
  ) => Promise<SyncReport>;
  executeBatchFn?: typeof executeSendBatch;
}

function formatBackupTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(
    d.getUTCMinutes()
  )}${pad(d.getUTCSeconds())}Z`;
}

export function createAmailService(deps: AmailServiceDeps) {
  const syncImpl = deps.syncFn ?? syncGmailReplies;
  const batchImpl = deps.executeBatchFn ?? executeSendBatch;

  let activeJob: JobSnapshot | null = null;
  let lastJob: JobSnapshot | null = null;
  let activeAbortController: AbortController | null = null;
  let activeJobPromise: Promise<void> | null = null;

  function requireGmailEnv(): GmailEnv {
    try {
      return deps.getGmailEnv();
    } catch (err) {
      throw new AmailServiceError(400, (err as Error).message);
    }
  }

  function getHealth() {
    const stuck = findStuckSendingEmails(deps.db);
    return {
      ok: true,
      service: 'amail',
      stuckSendingCount: stuck.length,
    };
  }

  function getStats() {
    const config = deps.getConfig();
    const startOfDayUtc = getStartOfDayUtcIso(config.limits.dailyCapTimezone);
    const stats = getStatsSummary(deps.db, startOfDayUtc);
    return {
      ...stats,
      dailyMax: config.limits.dailyMax,
      remainingToday: Math.max(0, config.limits.dailyMax - stats.sentToday),
      dailyCapTimezone: config.limits.dailyCapTimezone,
    };
  }

  function getContacts(filters: { status?: string; company?: string } = {}) {
    const contacts = listContacts(deps.db, filters);
    return { count: contacts.length, contacts };
  }

  function getReplies(filters: {
    classification?: ReplyClassification;
    company?: string;
    contact?: string;
    limit?: number;
  } = {}) {
    const replies = listReplies(deps.db, filters);
    return { count: replies.length, replies };
  }

  function getStuckEmails() {
    const emails = findStuckSendingEmails(deps.db);
    return { count: emails.length, emails };
  }

  function importContacts(rawItems: unknown, source = 'api', strict = false) {
    let validation;
    try {
      validation = validateContactImportBatch(rawItems);
    } catch (err) {
      throw new AmailServiceError(400, (err as Error).message);
    }

    if (strict && validation.errors.length > 0) {
      throw new AmailServiceError(400, 'Import failed strict validation.', validation.errors);
    }

    const config = deps.getConfig();
    const report =
      validation.validItems.length > 0
        ? importContactsBatch(deps.db, validation.validItems, source, {
            maxActivePerCompany: config.limits.maxActivePerCompany,
            companyCooldownDays: config.limits.companyCooldownDays,
          })
        : {
            imported: 0,
            skippedExisting: 0,
            companiesCreated: 0,
            importedEmails: [],
            skippedEmails: [],
          };

    return {
      ...report,
      validationErrors: validation.errors,
      intraBatchDuplicates: validation.intraBatchDuplicates,
    };
  }

  function previewContacts(options: { id?: string; limit?: number } = {}) {
    const config = deps.getConfig();
    const targets = options.id
      ? (() => {
          const single = findContactByIdOrEmail(deps.db, options.id);
          if (!single) throw new AmailServiceError(404, `Contact not found: ${options.id}`);
          return [single];
        })()
      : listContacts(deps.db, { status: 'new' }).slice(0, options.limit ?? 5);

    const previews = targets.map((contact) => {
      const rendered = renderEmailForContact(contact.template_name, contact, config.sender, {
        templatesDir: deps.templatesDir,
      });
      return {
        contactId: contact.id,
        name: contact.full_name,
        email: contact.email,
        company: contact.company_name,
        timezone: contact.timezone ?? config.window.defaultRecipientTimezone,
        template: contact.template_name,
        note: contact.note,
        subject: rendered.subject,
        bodyText: rendered.bodyText,
      };
    });

    return { count: previews.length, previews };
  }

  async function syncInbox(): Promise<SyncReport> {
    const env = requireGmailEnv();
    const config = deps.getConfig();
    return syncImpl(deps.db, env, {
      lookbackDays: config.followups.syncLookbackDays,
      oooSnoozeDays: config.followups.oooSnoozeDays,
    });
  }

  async function runOutreach(
    kind: JobKind,
    options: {
      limit?: number;
      dryRun?: boolean;
      confirm?: boolean;
      ignoreWindow?: boolean;
      skipSync?: boolean;
    } = {}
  ) {
    const dryRun = options.dryRun ?? false;
    const confirm = options.confirm ?? false;
    const ignoreWindow = options.ignoreWindow ?? false;
    const skipSync = options.skipSync ?? false;
    const config = deps.getConfig();

    if (!dryRun && activeJob && activeJob.state === 'running') {
      throw new AmailServiceError(409, `A "${activeJob.kind}" job (${activeJob.id}) is already running.`);
    }

    let env: GmailEnv | undefined;
    let syncReport: SyncReport | null = null;

    if (!dryRun && (!skipSync || confirm)) {
      env = requireGmailEnv();
      if (!skipSync) {
        syncReport = await syncImpl(deps.db, env, {
          lookbackDays: config.followups.syncLookbackDays,
          oooSnoozeDays: config.followups.oooSnoozeDays,
        });
      }
    }

    let prepared: PreparedSendItem[] = [];
    const skippedSummary: Record<string, number> = {};
    let sentToday = 0;
    let remainingDailyQuota = config.limits.dailyMax;

    if (kind === 'send') {
      const plan = selectSendCandidates(deps.db, config, {
        limit: options.limit,
        ignoreWindow,
      });
      sentToday = plan.sentToday;
      remainingDailyQuota = plan.remainingDailyQuota;
      for (const s of plan.skipped) {
        skippedSummary[s.reason] = (skippedSummary[s.reason] ?? 0) + 1;
      }
      prepared = plan.selected.map((contact) => ({
        contact,
        step: 0,
        templateName: contact.template_name,
        rendered: renderEmailForContact(contact.template_name, contact, config.sender, {
          templatesDir: deps.templatesDir,
        }),
      }));
    } else {
      const plan = selectFollowupCandidates(deps.db, config, {
        limit: options.limit,
        ignoreWindow,
      });
      sentToday = plan.sentToday;
      remainingDailyQuota = plan.remainingDailyQuota;
      for (const s of plan.skipped) {
        skippedSummary[s.reason] = (skippedSummary[s.reason] ?? 0) + 1;
      }
      prepared = plan.selected.map((candidate) => ({
        contact: candidate.contact,
        step: candidate.nextStep,
        templateName: candidate.templateName,
        inReplyTo: candidate.inReplyTo,
        references: candidate.references,
        rendered: renderEmailForContact(candidate.templateName, candidate.contact, config.sender, {
          templatesDir: deps.templatesDir,
          originalSubject: candidate.originalSubject,
        }),
      }));
    }

    const previewItems = prepared.map((item) => ({
      contactId: item.contact.id,
      step: item.step,
      name: item.contact.full_name,
      email: item.contact.email,
      company: item.contact.company_name,
      timezone: item.contact.timezone ?? config.window.defaultRecipientTimezone,
      template: item.templateName,
      note: item.contact.note,
      subject: item.rendered.subject,
      bodyText: item.rendered.bodyText,
    }));

    if (dryRun) {
      return {
        statusCode: 200,
        payload: {
          dryRun: true,
          kind,
          sentToday,
          dailyMax: config.limits.dailyMax,
          remainingDailyQuota,
          count: previewItems.length,
          skippedSummary,
          items: previewItems,
        },
      };
    }

    if (prepared.length === 0) {
      return {
        statusCode: 200,
        payload: {
          started: false,
          kind,
          message: 'No eligible contacts ready right now.',
          sentToday,
          dailyMax: config.limits.dailyMax,
          remainingDailyQuota,
          skippedSummary,
          syncReport,
        },
      };
    }

    if (!confirm) {
      return {
        statusCode: 400,
        payload: {
          error: 'Confirmation required: re-submit with "confirm": true to send this batch.',
          count: previewItems.length,
          items: previewItems.map(({ bodyText: _body, ...summary }) => summary),
        },
      };
    }

    const controller = new AbortController();
    const job: JobSnapshot = {
      id: randomUUID(),
      kind,
      state: 'running',
      total: prepared.length,
      sent: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      recentEvents: [],
    };

    activeJob = job;
    activeAbortController = controller;

    activeJobPromise = batchImpl(deps.db, prepared, {
      dryRun: false,
      yes: true,
      quiet: true,
      installSigint: false,
      signal: controller.signal,
      config,
      env,
      onProgress: (ev) => {
        if (ev.status === 'sent') job.sent += 1;
        if (ev.status === 'failed') job.failed += 1;
        job.recentEvents.push(ev);
        if (job.recentEvents.length > 50) job.recentEvents.shift();
      },
    })
      .then((res) => {
        job.state = res.aborted ? 'aborted' : 'completed';
      })
      .catch((err: unknown) => {
        job.state = 'failed';
        job.error = (err as Error).message;
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        lastJob = { ...job, recentEvents: [...job.recentEvents] };
        activeJob = null;
        activeAbortController = null;
        activeJobPromise = null;
      });

    return {
      statusCode: 202,
      payload: {
        started: true,
        syncReport,
        job,
      },
    };
  }

  function getJobState() {
    return { activeJob, lastJob };
  }

  function stopActiveJob(): { stopping: boolean; jobId?: string } {
    if (!activeJob || activeJob.state !== 'running' || !activeAbortController) {
      return { stopping: false };
    }
    activeAbortController.abort();
    return { stopping: true, jobId: activeJob.id };
  }

  async function waitForActiveJob(): Promise<void> {
    if (activeJobPromise) {
      await activeJobPromise;
    }
  }

  function markContact(idOrEmail: string, outcome: 'referred' | 'coffee_chat' | 'declined' | 'opted_out') {
    const contact = findContactByIdOrEmail(deps.db, idOrEmail);
    if (!contact) {
      throw new AmailServiceError(404, `Contact not found: ${idOrEmail}`);
    }
    const { pausedPeers } = markContactOutcome(deps.db, contact.id, outcome);
    return {
      contactId: contact.id,
      email: contact.email,
      company: contact.company_name,
      outcome,
      pausedPeers,
    };
  }

  function resolveStuck(
    emailId: number,
    resolution: 'sent' | 'failed',
    options: { messageId?: string; reason?: string } = {}
  ) {
    try {
      resolveStuckEmail(deps.db, emailId, resolution, options);
    } catch (err) {
      throw new AmailServiceError(400, (err as Error).message);
    }
    return { emailId, resolution };
  }

  async function backup(outPath?: string) {
    const dest = outPath ?? path.join('backups', `amail-${formatBackupTimestamp(new Date())}.db`);
    const pages = await backupDb(deps.db, dest);
    return { path: path.resolve(dest), pages };
  }

  async function runDoctor() {
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

    let config: AppConfig | null = null;
    try {
      config = deps.getConfig();
      checks.push({
        name: 'config',
        ok: true,
        detail: `sender=${config.sender.myName}, dailyMax=${config.limits.dailyMax}`,
      });
    } catch (err) {
      checks.push({ name: 'config', ok: false, detail: (err as Error).message });
    }

    let env: GmailEnv | null = null;
    try {
      env = deps.getGmailEnv();
      checks.push({ name: 'env', ok: true, detail: `GMAIL_USER=${env.GMAIL_USER}` });
    } catch (err) {
      checks.push({ name: 'env', ok: false, detail: (err as Error).message });
    }

    const stuck = findStuckSendingEmails(deps.db);
    checks.push({
      name: 'sqlite',
      ok: stuck.length === 0,
      detail: stuck.length === 0 ? 'SQLite ready, 0 stuck sending rows' : `${stuck.length} stuck sending row(s)`,
    });

    const templatesDir = path.resolve(deps.templatesDir ?? './templates');
    if (!fs.existsSync(templatesDir)) {
      checks.push({ name: 'templates', ok: false, detail: `Directory not found: ${templatesDir}` });
    } else {
      const files = fs.readdirSync(templatesDir).filter((f) => f.endsWith('.txt'));
      for (const file of files) {
        try {
          loadTemplate(file, templatesDir);
          checks.push({ name: `template:${file}`, ok: true, detail: 'Valid' });
        } catch (err) {
          checks.push({ name: `template:${file}`, ok: false, detail: (err as Error).message });
        }
      }
    }

    if (config?.sender.resumeAttachmentPath) {
      const resolvedResume = path.resolve(config.sender.resumeAttachmentPath);
      checks.push({
        name: 'resumeAttachment',
        ok: fs.existsSync(resolvedResume),
        detail: fs.existsSync(resolvedResume) ? resolvedResume : `Missing: ${resolvedResume}`,
      });
    }

    if (env) {
      const transporter = createGmailTransporter(env);
      try {
        await verifyGmailSmtp(transporter);
        checks.push({ name: 'gmail_smtp', ok: true, detail: 'Authenticated (smtp.gmail.com:465)' });
      } catch (err) {
        checks.push({ name: 'gmail_smtp', ok: false, detail: (err as Error).message });
      } finally {
        transporter.close();
      }

      try {
        await verifyGmailImap(env);
        checks.push({ name: 'gmail_imap', ok: true, detail: 'Authenticated (imap.gmail.com:993)' });
      } catch (err) {
        checks.push({ name: 'gmail_imap', ok: false, detail: (err as Error).message });
      }
    }

    return {
      ok: checks.every((c) => c.ok),
      checks,
    };
  }

  return {
    getHealth,
    getStats,
    getContacts,
    getReplies,
    getStuckEmails,
    importContacts,
    previewContacts,
    syncInbox,
    runOutreach,
    getJobState,
    stopActiveJob,
    waitForActiveJob,
    markContact,
    resolveStuck,
    backup,
    runDoctor,
  };
}

export type AmailService = ReturnType<typeof createAmailService>;
