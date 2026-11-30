import pc from 'picocolors';
import { z } from 'zod';
import { findContactByIdOrEmail, markContactOutcome, openDb } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';

const OutcomeSchema = z.enum(['referred', 'coffee_chat', 'declined', 'opted_out']);

export function runMarkCommand(idOrEmail: string, options: { outcome: string }): void {
  const parsed = OutcomeSchema.safeParse(options.outcome);
  if (!parsed.success) {
    throw new Error('Invalid --outcome. Allowed values: referred, coffee_chat, declined, opted_out');
  }

  const env = loadEnv({ requireGmail: false });
  const db = openDb(env.DB_PATH);

  try {
    const contact = findContactByIdOrEmail(db, idOrEmail);
    if (!contact) {
      throw new Error(`Contact not found: ${idOrEmail}`);
    }

    const { pausedPeers } = markContactOutcome(db, contact.id, parsed.data);
    console.log(pc.green(`Marked ${contact.full_name} <${contact.email}> (${contact.company_name}) as "${parsed.data}".`));
    if (pausedPeers > 0) {
      console.log(pc.yellow(`Auto-paused ${pausedPeers} remaining "new" contact(s) at ${contact.company_name}.`));
    }
  } finally {
    db.close();
  }
}
