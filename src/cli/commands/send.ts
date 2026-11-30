import pc from 'picocolors';
import { openDb } from '../../db.js';
import { syncGmailReplies } from '../../email/imapSync.js';
import { renderEmailForContact } from '../../email/templateEngine.js';
import { selectSendCandidates } from '../../engine/queuePlanner.js';
import { executeSendBatch, type PreparedSendItem } from '../../engine/sendRunner.js';
import { loadConfig } from '../../schemas/config.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { warnIfStuckSending } from '../helpers.js';

export async function runSendCommand(options: {
  limit?: string;
  dryRun?: boolean;
  yes?: boolean;
  ignoreWindow?: boolean;
  skipSync?: boolean;
}): Promise<void> {
  const cfg = loadConfig();
  const env = options.dryRun ? loadEnv({ requireGmail: false }) : (loadEnv({ requireGmail: true }) as GmailEnv);
  const db = openDb(env.DB_PATH);

  try {
    warnIfStuckSending(db);

    if (!options.dryRun && !options.skipSync) {
      console.log(pc.dim(`Running pre-send IMAP sync (last ${cfg.followups.syncLookbackDays} days)...`));
      const syncReport = await syncGmailReplies(db, env as GmailEnv, {
        lookbackDays: cfg.followups.syncLookbackDays,
        oooSnoozeDays: cfg.followups.oooSnoozeDays,
      });
      console.log(
        pc.dim(
          `Sync: ${syncReport.newReplies} new reply(ies), ${syncReport.newBounces} bounce(s), ${syncReport.newAutoReplies} OOO.`
        )
      );
    }

    const parsedLimit = options.limit !== undefined ? Number(options.limit) : undefined;
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit <= 0)) {
      throw new Error(`Invalid --limit value: ${options.limit}`);
    }

    const plan = selectSendCandidates(db, cfg, {
      limit: parsedLimit,
      ignoreWindow: options.ignoreWindow,
    });

    console.log(
      pc.dim(
        `Daily quota: ${plan.sentToday}/${plan.dailyMax} sent today (${plan.remainingDailyQuota} remaining, TZ=${cfg.limits.dailyCapTimezone})`
      )
    );

    if (plan.skipped.length > 0) {
      const counts = new Map<string, number>();
      for (const s of plan.skipped) {
        counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
      }
      const summary = Array.from(counts.entries())
        .map(([reason, cnt]) => `${reason}=${cnt}`)
        .join(', ');
      console.log(pc.dim(`Skipped eligible pool: ${summary}`));
    }

    if (plan.selected.length === 0) {
      console.log(pc.yellow('No contacts eligible to send right now.'));
      return;
    }

    const prepared: PreparedSendItem[] = plan.selected.map((contact) => ({
      contact,
      step: 0,
      templateName: contact.template_name,
      rendered: renderEmailForContact(contact.template_name, contact, cfg.sender),
    }));

    const result = await executeSendBatch(db, prepared, {
      dryRun: options.dryRun,
      yes: options.yes,
      config: cfg,
      env: options.dryRun ? undefined : (env as GmailEnv),
    });

    if (!options.dryRun && !result.aborted) {
      console.log(pc.bold(`\nSend summary: ${pc.green(`${result.sent} sent`)}, ${pc.red(`${result.failed} failed`)}.`));
    }
  } finally {
    db.close();
  }
}
