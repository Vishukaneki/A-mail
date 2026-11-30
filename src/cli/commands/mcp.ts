import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openDb } from '../../db.js';
import { createAmailMcpServer } from '../../mcp/server.js';
import { loadEnv, type GmailEnv } from '../../schemas/env.js';
import { createAmailService } from '../../service.js';
import { loadConfigOrDefaults } from '../helpers.js';

function resolveProjectRoot(explicitRoot?: string): string {
  if (explicitRoot) {
    return path.resolve(explicitRoot);
  }
  if (process.env.AMAIL_ROOT) {
    return path.resolve(process.env.AMAIL_ROOT);
  }

  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, 'config.json')) || fs.existsSync(path.join(cwd, '.env'))) {
    return cwd;
  }

  // Fallback to package root relative to src/cli/commands/mcp.ts or dist/cli/commands/mcp.js
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../..');
}

export async function runMcpCommand(options: { root?: string }): Promise<void> {
  const root = resolveProjectRoot(options.root);
  if (fs.existsSync(root) && process.cwd() !== root) {
    process.chdir(root);
  }

  const baseEnv = loadEnv({ requireGmail: false });
  const db = openDb(baseEnv.DB_PATH);

  const service = createAmailService({
    db,
    getConfig: () => loadConfigOrDefaults(),
    getGmailEnv: () => loadEnv({ requireGmail: true }) as GmailEnv,
  });

  const mcpServer = createAmailMcpServer(service);
  const transport = new StdioServerTransport();

  await mcpServer.connect(transport);

  await new Promise<void>((resolve) => {
    let closed = false;
    const shutdown = async () => {
      if (closed) return;
      closed = true;
      service.stopActiveJob();
      await service.waitForActiveJob();
      await mcpServer.close().catch(() => {});
      db.close();
      resolve();
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    process.stdin.once('end', () => void shutdown());
  });
}
