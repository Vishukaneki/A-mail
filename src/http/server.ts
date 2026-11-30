import { timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { type ReplyClassification } from '../db.js';
import { AmailServiceError, createAmailService, type AmailServiceDeps } from '../service.js';

export interface AmailHttpServerDeps extends AmailServiceDeps {
  apiToken?: string;
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

const PreviewBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(50).optional().default(5),
});

const OutreachBodySchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  dryRun: z.boolean().optional().default(false),
  confirm: z.boolean().optional().default(false),
  ignoreWindow: z.boolean().optional().default(false),
  skipSync: z.boolean().optional().default(false),
});

const MarkBodySchema = z.object({
  outcome: z.enum(['referred', 'coffee_chat', 'declined', 'opted_out']),
});

const ResolveBodySchema = z.object({
  resolution: z.enum(['sent', 'failed']),
  messageId: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1).optional(),
});

const BackupBodySchema = z.object({
  out: z.string().trim().min(1).optional(),
});

const ImportObjectSchema = z.object({
  contacts: z.array(z.unknown()),
  source: z.string().trim().min(1).optional().default('http-api'),
  strict: z.boolean().optional().default(false),
});

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large (max 2MB).');
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body.');
  }
}

function parseWithSchema<TSchema extends z.ZodTypeAny>(schema: TSchema, raw: unknown): z.infer<TSchema> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      400,
      'Request validation failed.',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
    );
  }
  return parsed.data as z.infer<TSchema>;
}

function isAuthorized(req: IncomingMessage, apiToken?: string): boolean {
  if (!apiToken) return true;
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return false;
  const provided = Buffer.from(auth.slice('Bearer '.length).trim(), 'utf8');
  const expected = Buffer.from(apiToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export function createAmailHttpServer(deps: AmailHttpServerDeps) {
  const service = createAmailService(deps);

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, service.getHealth());
        return;
      }

      if (!isAuthorized(req, deps.apiToken)) {
        sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token.' });
        return;
      }

      if (method === 'GET' && pathname === '/stats') {
        sendJson(res, 200, service.getStats());
        return;
      }

      if (method === 'GET' && pathname === '/contacts') {
        const status = url.searchParams.get('status') ?? undefined;
        const company = url.searchParams.get('company') ?? undefined;
        sendJson(res, 200, service.getContacts({ status, company }));
        return;
      }

      if (method === 'GET' && pathname === '/replies') {
        const classificationParam = url.searchParams.get('classification') ?? undefined;
        const classification =
          classificationParam === 'reply' || classificationParam === 'bounce' || classificationParam === 'auto_reply'
            ? (classificationParam as ReplyClassification)
            : undefined;
        const company = url.searchParams.get('company') ?? undefined;
        const contact = url.searchParams.get('contact') ?? undefined;
        const limitStr = url.searchParams.get('limit');
        const limit = limitStr ? Number(limitStr) : undefined;
        sendJson(res, 200, service.getReplies({ classification, company, contact, limit }));
        return;
      }

      if (method === 'GET' && pathname === '/emails/stuck') {
        sendJson(res, 200, service.getStuckEmails());
        return;
      }

      if (method === 'GET' && pathname === '/jobs/status') {
        sendJson(res, 200, service.getJobState());
        return;
      }

      if (method === 'POST' && pathname === '/jobs/stop') {
        const result = service.stopActiveJob();
        if (!result.stopping) {
          sendJson(res, 404, { error: 'No active background send/followup job is running.' });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/import') {
        const raw = await readJsonBody(req);
        let itemsInput: unknown;
        let source = 'http-api';
        let strict = false;

        if (Array.isArray(raw)) {
          itemsInput = raw;
        } else {
          const parsedObj = parseWithSchema(ImportObjectSchema, raw);
          itemsInput = parsedObj.contacts;
          source = parsedObj.source;
          strict = parsedObj.strict;
        }

        sendJson(res, 200, service.importContacts(itemsInput, source, strict));
        return;
      }

      if (method === 'POST' && pathname === '/preview') {
        const raw = await readJsonBody(req);
        const body = parseWithSchema(PreviewBodySchema, raw);
        sendJson(res, 200, service.previewContacts(body));
        return;
      }

      if (method === 'POST' && pathname === '/send') {
        const raw = await readJsonBody(req);
        const input = parseWithSchema(OutreachBodySchema, raw);
        const resOut = await service.runOutreach('send', input);
        sendJson(res, resOut.statusCode, resOut.payload);
        return;
      }

      if (method === 'POST' && pathname === '/followup') {
        const raw = await readJsonBody(req);
        const input = parseWithSchema(OutreachBodySchema, raw);
        const resOut = await service.runOutreach('followup', input);
        sendJson(res, resOut.statusCode, resOut.payload);
        return;
      }

      if (method === 'POST' && pathname === '/sync') {
        sendJson(res, 200, await service.syncInbox());
        return;
      }

      if (method === 'POST' && pathname === '/backup') {
        const raw = await readJsonBody(req);
        const body = parseWithSchema(BackupBodySchema, raw);
        sendJson(res, 200, await service.backup(body.out));
        return;
      }

      const markMatch = pathname.match(/^\/contacts\/([^/]+)\/mark$/);
      if (method === 'PATCH' && markMatch) {
        const idOrEmail = decodeURIComponent(markMatch[1]!);
        const raw = await readJsonBody(req);
        const body = parseWithSchema(MarkBodySchema, raw);
        sendJson(res, 200, service.markContact(idOrEmail, body.outcome));
        return;
      }

      const resolveMatch = pathname.match(/^\/emails\/(\d+)\/resolve$/);
      if (method === 'POST' && resolveMatch) {
        const emailId = Number(resolveMatch[1]);
        const raw = await readJsonBody(req);
        const body = parseWithSchema(ResolveBodySchema, raw);
        sendJson(
          res,
          200,
          service.resolveStuck(emailId, body.resolution, {
            messageId: body.messageId,
            reason: body.reason,
          })
        );
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof HttpError || err instanceof AmailServiceError) {
        sendJson(res, err.statusCode, err.details ? { error: err.message, details: err.details } : { error: err.message });
        return;
      }
      sendJson(res, 500, { error: (err as Error).message || 'Internal server error' });
    }
  });

  return {
    server,
    service,
    stopActiveJob: () => service.stopActiveJob().stopping,
    waitForActiveJob: () => service.waitForActiveJob(),
    getJobState: () => service.getJobState(),
  };
}
