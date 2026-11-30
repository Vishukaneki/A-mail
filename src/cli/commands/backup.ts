import path from 'node:path';
import pc from 'picocolors';
import { backupDb, openDb } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';

function formatBackupTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(
    d.getUTCMinutes()
  )}${pad(d.getUTCSeconds())}Z`;
}

export async function runBackupCommand(options: { out?: string }): Promise<void> {
  const env = loadEnv({ requireGmail: false });
  const db = openDb(env.DB_PATH);

  try {
    const dest = options.out ?? path.join('backups', `amail-${formatBackupTimestamp(new Date())}.db`);
    const pages = await backupDb(db, dest);
    console.log(pc.green(`Backup written safely (WAL-consistent) to ${path.resolve(dest)} (${pages} pages).`));
  } finally {
    db.close();
  }
}
