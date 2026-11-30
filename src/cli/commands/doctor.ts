import fs from 'node:fs';
import path from 'node:path';
import pc from 'picocolors';
import { openDb } from '../../db.js';
import { verifyGmailImap } from '../../email/imapSync.js';
import { createGmailTransporter, verifyGmailSmtp } from '../../email/mailer.js';
import { loadTemplate } from '../../email/templateEngine.js';
import { loadConfig } from '../../schemas/config.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { warnIfStuckSending } from '../helpers.js';

export async function runDoctorCommand(): Promise<void> {
  let ok = true;
  console.log(pc.bold('\nAmail Doctor\n────────────'));

  let config;
  try {
    config = loadConfig();
    console.log(pc.green(`✓ config.json valid (sender: ${config.sender.myName}, dailyMax: ${config.limits.dailyMax})`));
  } catch (err) {
    ok = false;
    console.log(pc.red(`✗ config.json: ${(err as Error).message}`));
  }

  let env: GmailEnv | null = null;
  try {
    env = loadEnv({ requireGmail: true }) as GmailEnv;
    console.log(pc.green(`✓ .env valid (GMAIL_USER: ${env.GMAIL_USER})`));
  } catch (err) {
    ok = false;
    console.log(pc.red(`✗ .env: ${(err as Error).message}`));
  }

  const dbPath = env?.DB_PATH ?? loadEnv({ requireGmail: false }).DB_PATH;
  try {
    const db = openDb(dbPath);
    const stuckCount = warnIfStuckSending(db);
    db.close();
    console.log(pc.green(`✓ SQLite database ready at ${path.resolve(dbPath)}`));
    if (stuckCount > 0) ok = false;
  } catch (err) {
    ok = false;
    console.log(pc.red(`✗ SQLite DB: ${(err as Error).message}`));
  }

  const templatesDir = path.resolve('./templates');
  if (!fs.existsSync(templatesDir)) {
    ok = false;
    console.log(pc.red(`✗ templates/ directory not found at ${templatesDir}`));
  } else {
    const files = fs.readdirSync(templatesDir).filter((f) => f.endsWith('.txt'));
    for (const file of files) {
      try {
        loadTemplate(file, templatesDir);
        console.log(pc.green(`✓ Template valid: ${file}`));
      } catch (err) {
        ok = false;
        console.log(pc.red(`✗ Template ${file}: ${(err as Error).message}`));
      }
    }
  }

  if (config?.sender.resumeAttachmentPath) {
    const resolvedResume = path.resolve(config.sender.resumeAttachmentPath);
    if (fs.existsSync(resolvedResume)) {
      console.log(pc.green(`✓ Resume attachment exists: ${resolvedResume}`));
    } else {
      ok = false;
      console.log(pc.red(`✗ Resume attachment missing: ${resolvedResume}`));
    }
  }

  if (env) {
    const transporter = createGmailTransporter(env);
    try {
      await verifyGmailSmtp(transporter);
      console.log(pc.green('✓ Gmail SMTP authentication succeeded (smtp.gmail.com:465)'));
    } catch (err) {
      ok = false;
      console.log(pc.red(`✗ Gmail SMTP verification failed: ${(err as Error).message}`));
    } finally {
      transporter.close();
    }

    try {
      await verifyGmailImap(env);
      console.log(pc.green('✓ Gmail IMAP authentication succeeded (imap.gmail.com:993)'));
    } catch (err) {
      ok = false;
      console.log(pc.red(`✗ Gmail IMAP verification failed: ${(err as Error).message}`));
    }
  }

  if (!ok) {
    throw new Error('Doctor found one or more issues above.');
  }
  console.log(pc.green('\nAll checks passed.\n'));
}
