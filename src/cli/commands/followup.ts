import pc from 'picocolors';
import { openDb } from '../../db.js';
import { syncGmailReplies } from '../../email/imapSync.js';
import { renderEmailForContact } from '../../email/templateEngine.js';
import { selectFollowupCandidates } from '../../engine/followupPlanner.js';
import { executeSendBatch, type PreparedSendItem } from '../../engine/sendRunner.js';
import { loadConfig } from '../../schemas/config.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { warnIfStuckSending } from '../helpers.js';

export async function runFollowupCommand(options: {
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
      console.log(pc.dim(`Running pre-followup IMAP sync (last ${cfg.followups.syncLookbackDays} days)...`));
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

    const plan = selectFollowupCandidates(db, cfg, {
      limit: parsedLimit,
      ignoreWindow: options.ignoreWindow,
    });

    console.log(
      pc.dim(
        `Daily quota: ${plan.sentToday}/${plan.dailyMax} sent today (${plan.remainingDailyQuota} remaining, TZ=${cfg.limits.dailyCapTimezone})`
      )
    );

    if (plan.selected.length === 0) {
      console.log(pc.yellow('No follow-ups due right now.'));
      return;
    }

    const prepared: PreparedSendItem[] = plan.selected.map((candidate) => ({
      contact: candidate.contact,
      step: candidate.nextStep,
      templateName: candidate.templateName,
      inReplyTo: candidate.inReplyTo,
      references: candidate.references,
      rendered: renderEmailForContact(candidate.templateName, candidate.contact, cfg.sender, {
        originalSubject: candidate.originalSubject,
      }),
    }));

    const result = await executeSendBatch(db, prepared, {
      dryRun: options.dryRun,
      yes: options.yes,
      config: cfg,
      env: options.dryRun ? undefined : (env as GmailEnv),
    });

    if (!options.dryRun && !result.aborted) {
      console.log(pc.bold(`\nFollow-up summary: ${pc.green(`${result.sent} sent`)}, ${pc.red(`${result.failed} failed`)}.`));
    }
  } finally {
    db.close();
  }
}
