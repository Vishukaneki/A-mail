import pc from 'picocolors';
import { openDb } from '../../db.js';
import { syncGmailReplies } from '../../email/imapSync.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { loadConfigOrDefaults, warnIfStuckSending } from '../helpers.js';

export async function runSyncCommand(): Promise<void> {
  const env = loadEnv({ requireGmail: true }) as GmailEnv;
  const cfg = loadConfigOrDefaults();
  const db = openDb(env.DB_PATH);

  try {
    warnIfStuckSending(db);
    console.log(pc.dim(`Syncing Gmail INBOX (last ${cfg.followups.syncLookbackDays} days)...`));

    const report = await syncGmailReplies(db, env, {
      lookbackDays: cfg.followups.syncLookbackDays,
      oooSnoozeDays: cfg.followups.oooSnoozeDays,
    });

    console.log(
      pc.green(
        `Sync complete: scanned ${report.scanned} message(s) — ${report.newReplies} reply(ies), ${report.newBounces} bounce(s), ${report.newAutoReplies} auto-reply(ies).`
      )
    );

    for (const item of report.matchedContacts) {
      const label =
        item.classification === 'reply'
          ? pc.green('REPLY')
          : item.classification === 'bounce'
            ? pc.red('BOUNCE')
            : pc.yellow('OOO');
      console.log(`  [${label}] ${item.email} — ${item.subject}`);
    }
  } finally {
    db.close();
  }
}
