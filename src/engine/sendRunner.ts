import type { DatabaseSync } from 'node:sqlite';
import Table from 'cli-table3';
import pc from 'picocolors';
import { beginEmailSend, markEmailFailed, markEmailSent, type ContactWithCompany } from '../db.js';
import { createGmailTransporter, sendGmailMessage } from '../email/mailer.js';
import type { RenderedEmail } from '../email/templateEngine.js';
import type { AppConfig } from '../schemas/config.js';
import type { GmailEnv } from '../schemas/env.js';
import { confirmAction, truncate } from '../cli/helpers.js';
import { pickRandomDelaySeconds, sleepWithAbort } from './scheduler.js';

export interface PreparedSendItem {
  contact: ContactWithCompany;
  step: number;
  templateName: string;
  rendered: RenderedEmail;
  inReplyTo?: string;
  references?: string[];
}

export interface SendProgressEvent {
  index: number;
  total: number;
  email: string;
  company: string;
  step: number;
  status: 'sent' | 'failed';
  messageId?: string;
  error?: string;
}

export interface SendBatchOptions {
  dryRun?: boolean;
  yes?: boolean;
  quiet?: boolean;
  installSigint?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: SendProgressEvent) => void;
  config: AppConfig;
  env?: GmailEnv;
}

export function printBatchPreviewTable(items: PreparedSendItem[], defaultTz: string): void {
  const table = new Table({
    head: ['ID', 'Step', 'Name', 'Email', 'Company', 'TZ', 'Template', 'Note'],
    wordWrap: true,
  });

  for (const item of items) {
    table.push([
      item.contact.id,
      item.step === 0 ? 'initial' : `followup-${item.step}`,
      truncate(item.contact.full_name, 18),
      truncate(item.contact.email, 26),
      truncate(item.contact.company_name, 16),
      item.contact.timezone ?? defaultTz,
      item.templateName,
      truncate(item.contact.note, 28),
    ]);
  }

  console.log(table.toString());
}

export async function executeSendBatch(
  db: DatabaseSync,
  items: PreparedSendItem[],
  options: SendBatchOptions
): Promise<{ sent: number; failed: number; aborted: boolean }> {
  if (items.length === 0) {
    return { sent: 0, failed: 0, aborted: false };
  }

  if (!options.quiet) {
    printBatchPreviewTable(items, options.config.window.defaultRecipientTimezone);
  }

  if (options.dryRun) {
    if (!options.quiet) {
      console.log(pc.cyan(`\n[DRY RUN] Rendered ${items.length} email(s). No emails were sent:\n`));
      for (const item of items) {
        console.log(pc.bold(`--- To: ${item.contact.full_name} <${item.contact.email}> (${item.contact.company_name}) ---`));
        console.log(pc.bold(`Subject: ${item.rendered.subject}`));
        console.log(item.rendered.bodyText);
      }
    }
    return { sent: 0, failed: 0, aborted: false };
  }

  if (!options.yes) {
    const confirmed = await confirmAction(`Send these ${items.length} email(s)?`);
    if (!confirmed) {
      if (!options.quiet) console.log(pc.yellow('Cancelled. Nothing was sent.'));
      return { sent: 0, failed: 0, aborted: true };
    }
  }

  if (!options.env) {
    throw new Error('Gmail credentials are required to send emails.');
  }

  const transporter = createGmailTransporter(options.env);
  const controller = new AbortController();
  let interrupted = options.signal?.aborted ?? false;
  if (interrupted) controller.abort();

  const onExternalAbort = () => {
    interrupted = true;
    controller.abort();
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const useSigint = options.installSigint !== false;
  const onSigint = () => {
    if (!interrupted) {
      interrupted = true;
      if (!options.quiet) console.log(pc.yellow('\nSIGINT received — finishing current step and stopping safely...'));
      controller.abort();
    } else {
      process.exit(130);
    }
  };
  if (useSigint) {
    process.on('SIGINT', onSigint);
  }

  let sent = 0;
  let failed = 0;

  try {
    for (let i = 0; i < items.length; i++) {
      if (interrupted) break;
      const item = items[i]!;

      const emailRow = beginEmailSend(db, {
        contactId: item.contact.id,
        companyId: item.contact.company_id,
        step: item.step,
        subject: item.rendered.subject,
        bodyText: item.rendered.bodyText,
        inReplyTo: item.inReplyTo ?? null,
        referencesHeader: item.references ? item.references.join(' ') : null,
      });

      try {
        const res = await sendGmailMessage(transporter, {
          fromName: options.config.sender.myName,
          fromEmail: options.env.GMAIL_USER,
          to: item.contact.email,
          subject: item.rendered.subject,
          text: item.rendered.bodyText,
          inReplyTo: item.inReplyTo,
          references: item.references,
          attachmentPath: options.config.sender.resumeAttachmentPath,
        });

        markEmailSent(db, emailRow.id, res.messageId, res.response);
        sent += 1;
        options.onProgress?.({
          index: i + 1,
          total: items.length,
          email: item.contact.email,
          company: item.contact.company_name,
          step: item.step,
          status: 'sent',
          messageId: res.messageId,
        });
        if (!options.quiet) {
          console.log(
            pc.green(
              `[${i + 1}/${items.length}] Sent step=${item.step} to ${item.contact.email} (${item.contact.company_name}) Message-ID=${res.messageId}`
            )
          );
        }
      } catch (err) {
        const errMsg = (err as Error).message;
        markEmailFailed(db, emailRow.id, errMsg);
        failed += 1;
        options.onProgress?.({
          index: i + 1,
          total: items.length,
          email: item.contact.email,
          company: item.contact.company_name,
          step: item.step,
          status: 'failed',
          error: errMsg,
        });
        if (!options.quiet) {
          console.error(pc.red(`[${i + 1}/${items.length}] Failed for ${item.contact.email}: ${errMsg}`));
        }
      }

      if (i < items.length - 1 && !interrupted) {
        const delaySec = pickRandomDelaySeconds(
          options.config.limits.minDelaySeconds,
          options.config.limits.maxDelaySeconds
        );
        if (!options.quiet) {
          console.log(pc.dim(`Waiting ${delaySec}s before next email... (Ctrl+C to stop cleanly)`));
        }
        const waitOutcome = await sleepWithAbort(delaySec * 1000, controller.signal);
        if (waitOutcome === 'aborted') {
          break;
        }
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (useSigint) {
      process.off('SIGINT', onSigint);
    }
    transporter.close();
  }

  return { sent, failed, aborted: interrupted };
}
