import pc from 'picocolors';
import { openDb } from '../../db.js';
import { createAmailHttpServer } from '../../http/server.js';
import { loadConfig } from '../../schemas/config.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { loadConfigOrDefaults, warnIfStuckSending } from '../helpers.js';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export async function runServeCommand(options: {
  port?: string;
  host?: string;
  allowUnauthenticated?: boolean;
}): Promise<void> {
  const port = options.port ? Number(options.port) : 3456;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }

  const host = (options.host ?? '127.0.0.1').trim();
  const baseEnv = loadEnv({ requireGmail: false });
  const apiToken = baseEnv.AMAIL_API_TOKEN?.trim() || undefined;

  if (!LOCAL_HOSTS.has(host) && !apiToken && !options.allowUnauthenticated) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}" without AMAIL_API_TOKEN set in .env (or pass --allow-unauthenticated).`
    );
  }

  const db = openDb(baseEnv.DB_PATH);
  warnIfStuckSending(db);

  const { server, stopActiveJob, waitForActiveJob } = createAmailHttpServer({
    db,
    getConfig: () => loadConfigOrDefaults(),
    getGmailEnv: () => loadEnv({ requireGmail: true }) as GmailEnv,
    apiToken,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(pc.green(`Amail HTTP API listening on http://${host}:${actualPort}`));
  console.log(pc.dim(`Auth: ${apiToken ? 'Bearer token enabled (AMAIL_API_TOKEN)' : 'Local unauthenticated mode'}`));
  console.log(pc.dim('Endpoints: GET /health, GET /stats, GET /contacts, POST /import, POST /preview, POST /send, POST /followup, POST /sync, GET /jobs/status, POST /jobs/stop'));

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(pc.yellow('\nShutting down HTTP server safely...'));
      stopActiveJob();
      await waitForActiveJob();
      server.close(() => {
        db.close();
        resolve();
      });
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  });
}
