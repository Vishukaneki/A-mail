import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { DatabaseSync } from 'node:sqlite';
import pc from 'picocolors';
import { findStuckSendingEmails } from '../db.js';
import { AppConfigSchema, loadConfig, type AppConfig } from '../schemas/config.js';

export function loadConfigOrDefaults(configPath = process.env.AMAIL_CONFIG || './config.json'): AppConfig {
  try {
    return loadConfig(configPath);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes('Config file not found')) {
      return AppConfigSchema.parse({ sender: { myName: 'User' } });
    }
    throw err;
  }
}

export function warnIfStuckSending(db: DatabaseSync): number {
  const stuck = findStuckSendingEmails(db);
  if (stuck.length === 0) return 0;

  console.log('');
  console.log(pc.bgRed(pc.white(pc.bold(` WARNING: ${stuck.length} email(s) stuck in "sending" state `))));
  console.log(pc.yellow('The previous run likely crashed mid-SMTP. These will NOT be retried automatically.'));
  console.log(pc.yellow('Check your Gmail "Sent" folder, then resolve each with:'));
  console.log(pc.yellow('  amail resolve <emailId> --sent   (if it is in Gmail Sent)'));
  console.log(pc.yellow('  amail resolve <emailId> --failed (if it was NOT sent)'));
  for (const row of stuck) {
    console.log(
      pc.yellow(`  - Email #${row.id}: step=${row.step} -> ${row.contact_name} <${row.contact_email}> (${row.company_name}) created ${row.created_at}`)
    );
  }
  console.log('');
  return stuck.length;
}

export async function confirmAction(question: string): Promise<boolean> {
  if (!input.isTTY) {
    return false;
  }
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}

export function truncate(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}
