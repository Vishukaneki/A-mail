import pc from 'picocolors';
import { findContactByIdOrEmail, listContacts, openDb } from '../../db.js';
import { renderEmailForContact } from '../../email/templateEngine.js';
import { loadConfig } from '../../schemas/config.js';
import { loadEnv } from '../../schemas/env.js';

export function runPreviewCommand(options: { id?: string; limit?: string }): void {
  const env = loadEnv({ requireGmail: false });
  const cfg = loadConfig();
  const db = openDb(env.DB_PATH);

  try {
    const targets = options.id
      ? (() => {
          const single = findContactByIdOrEmail(db, options.id);
          if (!single) throw new Error(`Contact not found: ${options.id}`);
          return [single];
        })()
      : listContacts(db, { status: 'new' }).slice(0, options.limit ? Number(options.limit) : 5);

    if (targets.length === 0) {
      console.log(pc.yellow('No "new" contacts available to preview.'));
      return;
    }

    for (const contact of targets) {
      const rendered = renderEmailForContact(contact.template_name, contact, cfg.sender);
      const tz = contact.timezone ?? cfg.window.defaultRecipientTimezone;
      console.log(pc.bold(`\n=== Contact #${contact.id}: ${contact.full_name} <${contact.email}> ===`));
      console.log(pc.dim(`Company: ${contact.company_name} | Template: ${contact.template_name} | TZ: ${tz}`));
      console.log(pc.cyan(`Subject: ${rendered.subject}`));
      console.log('────────────────────────────────────────');
      console.log(rendered.bodyText);
    }
  } finally {
    db.close();
  }
}
