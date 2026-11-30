import Table from 'cli-table3';
import pc from 'picocolors';
import { z } from 'zod';
import { listReplies, openDb } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';
import { truncate } from '../helpers.js';

const ClassificationSchema = z.enum(['reply', 'bounce', 'auto_reply']);

export function runRepliesCommand(options: {
  classification?: string;
  company?: string;
  contact?: string;
  limit?: string;
}): void {
  const classification = options.classification ? ClassificationSchema.parse(options.classification) : undefined;
  const limit = options.limit ? Number(options.limit) : 50;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`Invalid --limit value: ${options.limit}`);
  }

  const env = loadEnv({ requireGmail: false });
  const db = openDb(env.DB_PATH);

  try {
    const rows = listReplies(db, {
      classification,
      company: options.company,
      contact: options.contact,
      limit,
    });

    if (rows.length === 0) {
      console.log(pc.yellow('No synced replies found matching the given filters.'));
      return;
    }

    const table = new Table({
      head: ['Received', 'Type', 'Company', 'Contact', 'Subject', 'Snippet'],
      wordWrap: true,
    });

    for (const r of rows) {
      const badge =
        r.classification === 'reply'
          ? pc.green(r.classification)
          : r.classification === 'bounce'
            ? pc.red(r.classification)
            : pc.yellow(r.classification);

      table.push([
        r.received_at.slice(0, 10),
        badge,
        truncate(r.company_name, 16),
        truncate(`${r.contact_name} <${r.contact_email}>`, 26),
        truncate(r.subject ?? '-', 24),
        truncate(r.snippet ?? '-', 40),
      ]);
    }

    console.log(table.toString());
    console.log(pc.dim(`Showing ${rows.length} synced inbound message(s).`));
  } finally {
    db.close();
  }
}
