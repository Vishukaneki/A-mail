import pc from 'picocolors';
import { getStatsSummary, openDb } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';
import { getStartOfDayUtcIso } from '../../utils/time.js';
import { loadConfigOrDefaults, warnIfStuckSending } from '../helpers.js';

export function runStatsCommand(): void {
  const env = loadEnv({ requireGmail: false });
  const cfg = loadConfigOrDefaults();
  const db = openDb(env.DB_PATH);

  try {
    warnIfStuckSending(db);
    const startOfTodayUtc = getStartOfDayUtcIso(cfg.limits.dailyCapTimezone);
    const stats = getStatsSummary(db, startOfTodayUtc);
    const remainingToday = Math.max(0, cfg.limits.dailyMax - stats.sentToday);

    const contactedDenominator =
      (stats.byStatus.contacted ?? 0) +
      (stats.byStatus.followup_1_sent ?? 0) +
      (stats.byStatus.followup_2_sent ?? 0) +
      (stats.byStatus.replied ?? 0) +
      (stats.byStatus.bounced ?? 0) +
      (stats.byStatus.opted_out ?? 0);

    const replyRate = contactedDenominator > 0 ? ((stats.repliesCount / contactedDenominator) * 100).toFixed(1) : '0.0';

    console.log(pc.bold('\nAmail Outreach Stats'));
    console.log('────────────────────');
    console.log(`Companies        : ${stats.companiesTotal} total (${pc.green(`${stats.companiesReferred} referred`)})`);
    console.log(`Contacts         : ${stats.contactsTotal} total`);
    console.log(`  new            : ${stats.byStatus.new ?? 0}`);
    console.log(`  contacted      : ${stats.byStatus.contacted ?? 0}`);
    console.log(`  followup_1_sent: ${stats.byStatus.followup_1_sent ?? 0}`);
    console.log(`  replied        : ${pc.green(String(stats.byStatus.replied ?? 0))}`);
    console.log(`  bounced        : ${pc.red(String(stats.byStatus.bounced ?? 0))}`);
    console.log(`  paused/opt-out : ${(stats.byStatus.paused ?? 0) + (stats.byStatus.opted_out ?? 0)}`);
    console.log('');
    console.log(
      `Today's Quota    : ${stats.sentToday} / ${cfg.limits.dailyMax} sent (${remainingToday} remaining, TZ=${cfg.limits.dailyCapTimezone})`
    );
    console.log(`All-time Sent    : ${stats.totalSent} emails`);
    console.log(`Reply Rate       : ${replyRate}% (${stats.repliesCount} / ${contactedDenominator} reached)`);
    console.log(`Referrals        : ${pc.green(String(stats.referralsCount))}`);
    if (stats.stuckSendingCount > 0) {
      console.log(`Stuck Sending    : ${pc.red(String(stats.stuckSendingCount))} (run "amail list" or "amail resolve")`);
    }
    console.log('');
  } finally {
    db.close();
  }
}
