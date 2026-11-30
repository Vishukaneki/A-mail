import Table from 'cli-table3';
import pc from 'picocolors';
import { listContacts, openDb } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';
import { truncate, warnIfStuckSending } from '../helpers.js';

function colorStatus(status: string): string {
  switch (status) {
    case 'new':
      return pc.cyan(status);
    case 'contacted':
    case 'followup_1_sent':
    case 'followup_2_sent':
      return pc.blue(status);
    case 'replied':
      return pc.green(status);
    case 'bounced':
    case 'opted_out':
      return pc.red(status);
    case 'paused':
      return pc.yellow(status);
    default:
      return status;
  }
}

export function runListCommand(options: { status?: string; company?: string }): void {
  const env = loadEnv({ requireGmail: false });
  const db = openDb(env.DB_PATH);

  try {
    warnIfStuckSending(db);
    const rows = listContacts(db, {
      status: options.status,
      company: options.company,
    });

    if (rows.length === 0) {
      console.log(pc.yellow('No contacts found matching the given filters.'));
      return;
    }

    const table = new Table({
      head: ['ID', 'Company', 'Name', 'Email', 'Role', 'Status', 'Outcome', 'Last Contacted'],
      wordWrap: true,
    });

    for (const r of rows) {
      table.push([
        r.id,
        truncate(r.company_name, 18),
        truncate(r.full_name, 20),
        truncate(r.email, 28),
        truncate(r.target_role, 22),
        colorStatus(r.status),
        r.outcome === 'none' ? pc.dim('-') : pc.green(r.outcome),
        r.last_contacted_at ? r.last_contacted_at.slice(0, 10) : pc.dim('-'),
      ]);
    }

    console.log(table.toString());
    console.log(pc.dim(`Showing ${rows.length} contact(s).`));
  } finally {
    db.close();
  }
}
