import fs from 'node:fs';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import type { GmailEnv } from '../schemas/env.js';

export interface SendMailInput {
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachmentPath?: string | null;
}

export interface SendMailResult {
  messageId: string;
  response: string;
}

export function createGmailTransporter(env: GmailEnv): Transporter {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: env.GMAIL_USER,
      pass: env.GMAIL_APP_PASSWORD,
    },
  });
}

export async function verifyGmailSmtp(transporter: Transporter): Promise<void> {
  await transporter.verify();
}

export async function sendGmailMessage(transporter: Transporter, input: SendMailInput): Promise<SendMailResult> {
  const attachments: Array<{ filename: string; path: string }> = [];
  if (input.attachmentPath) {
    const resolved = path.resolve(input.attachmentPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Resume attachment not found: ${resolved}`);
    }
    attachments.push({
      filename: path.basename(resolved),
      path: resolved,
    });
  }

  const info = await transporter.sendMail({
    from: `"${input.fromName.replace(/"/g, '')}" <${input.fromEmail}>`,
    to: input.to,
    subject: input.subject,
    text: input.text,
    inReplyTo: input.inReplyTo,
    references: input.references,
    attachments: attachments.length > 0 ? attachments : undefined,
  });

  return {
    messageId: info.messageId,
    response: info.response,
  };
}
