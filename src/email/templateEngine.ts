import fs from 'node:fs';
import path from 'node:path';
import Handlebars from 'handlebars';
import type { ContactWithCompany } from '../db.js';
import type { AppConfig } from '../schemas/config.js';

export interface RenderedEmail {
  subject: string;
  bodyText: string;
}

const UNRESOLVED_TOKEN_RE = /\{\{[^{}]+\}\}/;

export function parseTemplateContent(raw: string, templateName: string): { subjectTemplate: string; bodyTemplate: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const firstLine = lines[0]?.trim() ?? '';

  if (!firstLine.toLowerCase().startsWith('subject:')) {
    throw new Error(`Template "${templateName}" must start with a "Subject: ..." first line.`);
  }

  const subjectTemplate = firstLine.slice('subject:'.length).trim();
  if (!subjectTemplate) {
    throw new Error(`Template "${templateName}" has an empty Subject line.`);
  }

  let bodyStartIdx = 1;
  while (bodyStartIdx < lines.length && lines[bodyStartIdx]?.trim() === '') {
    bodyStartIdx++;
  }

  const bodyTemplate = lines.slice(bodyStartIdx).join('\n').trim();
  if (!bodyTemplate) {
    throw new Error(`Template "${templateName}" has an empty body.`);
  }

  return { subjectTemplate, bodyTemplate };
}

export function loadTemplate(
  templateName: string,
  templatesDir = './templates'
): { subjectTemplate: string; bodyTemplate: string } {
  const safeName = templateName.replace(/\.txt$/i, '');
  const resolved = path.resolve(templatesDir, `${safeName}.txt`);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Template file not found: ${resolved}`);
  }
  return parseTemplateContent(fs.readFileSync(resolved, 'utf8'), safeName);
}

export function buildTemplateContext(
  contact: ContactWithCompany,
  sender: AppConfig['sender'],
  extra: { originalSubject?: string } = {}
): Record<string, string> {
  const requiredFields: Array<[string, string | null | undefined]> = [
    ['firstName', contact.first_name],
    ['fullName', contact.full_name],
    ['company', contact.company_name],
    ['role', contact.target_role],
    ['jobUrl', contact.job_url],
    ['note', contact.note],
    ['myName', sender.myName],
  ];

  for (const [key, value] of requiredFields) {
    if (!value || !value.trim()) {
      throw new Error(`Missing required template value "${key}" for contact <${contact.email}>.`);
    }
  }

  return {
    firstName: contact.first_name.trim(),
    fullName: contact.full_name.trim(),
    email: contact.email.trim(),
    company: contact.company_name.trim(),
    role: contact.target_role.trim(),
    jobUrl: contact.job_url.trim(),
    note: contact.note.trim(),
    contactTitle: contact.contact_title?.trim() ?? '',
    myName: sender.myName.trim(),
    myRole: sender.myRole.trim(),
    myLinkedIn: sender.myLinkedIn?.trim() ?? '',
    myGithub: sender.myGithub?.trim() ?? '',
    myPortfolio: sender.myPortfolio?.trim() ?? '',
    resumeUrl: sender.resumeUrl?.trim() ?? '',
    summaryLine: sender.summaryLine.trim(),
    originalSubject: extra.originalSubject?.trim() ?? '',
  };
}

export function renderTemplateStrings(
  subjectTemplate: string,
  bodyTemplate: string,
  context: Record<string, string>
): RenderedEmail {
  const compileOpts = { strict: true, noEscape: true } as const;
  const compiledSubject = Handlebars.compile(subjectTemplate, compileOpts);
  const compiledBody = Handlebars.compile(bodyTemplate, compileOpts);

  const subject = compiledSubject(context).replace(/\s+/g, ' ').trim();
  const bodyText = compiledBody(context).replace(/\n{3,}/g, '\n\n').trim() + '\n';

  if (!subject || UNRESOLVED_TOKEN_RE.test(subject)) {
    throw new Error(`Rendered subject is invalid or contains unresolved placeholders: "${subject}"`);
  }
  if (!bodyText.trim() || UNRESOLVED_TOKEN_RE.test(bodyText)) {
    throw new Error('Rendered email body is empty or contains unresolved placeholders.');
  }

  return { subject, bodyText };
}

export function renderEmailForContact(
  templateName: string,
  contact: ContactWithCompany,
  sender: AppConfig['sender'],
  options: { templatesDir?: string; originalSubject?: string } = {}
): RenderedEmail {
  const { subjectTemplate, bodyTemplate } = loadTemplate(templateName, options.templatesDir);
  const context = buildTemplateContext(contact, sender, { originalSubject: options.originalSubject });
  return renderTemplateStrings(subjectTemplate, bodyTemplate, context);
}
