import pc from 'picocolors';
import { findStuckSendingEmails, openDb, resolveStuckEmail } from '../../db.js';
import { loadEnv } from '../../schemas/env.js';

export function runResolveCommand(
  emailIdArg: string,
  options: { sent?: boolean; failed?: boolean; messageId?: string; reason?: string }
): void {
  const emailId = Number(emailIdArg);
  if (!Number.isInteger(emailId) || emailId <= 0) {
    throw new Error(`Invalid email ID: ${emailIdArg}`);
  }

  if (Boolean(options.sent) === Boolean(options.failed)) {
    throw new Error('Pass exactly one of --sent or --failed.');
  }

  const env = loadEnv({ requireGmail: false });
  const db = openDb(env.DB_PATH);

  try {
    const resolution = options.sent ? 'sent' : 'failed';
    resolveStuckEmail(db, emailId, resolution, {
      messageId: options.messageId,
      reason: options.reason,
    });
    console.log(pc.green(`Resolved stuck email #${emailId} as "${resolution}".`));

    const remaining = findStuckSendingEmails(db);
    if (remaining.length > 0) {
      console.log(pc.yellow(`${remaining.length} email(s) still stuck in "sending" state.`));
    }
  } finally {
    db.close();
  }
}
