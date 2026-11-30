import { z } from 'zod';
import { isValidTimeZone } from '../utils/time.js';

const BLOCKED_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'test.com', 'localhost']);

const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
]);

const COMPANY_SUFFIXES = new Set([
  'inc',
  'incorporated',
  'llc',
  'ltd',
  'limited',
  'corp',
  'corporation',
  'co',
  'company',
  'plc',
  'gmbh',
  'pvt',
  'private',
  'technologies',
  'technology',
  'tech',
  'labs',
]);

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof']);

export function normalizeCompanyName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=_`~()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = cleaned.split(' ').filter(Boolean);
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (last && COMPANY_SUFFIXES.has(last)) {
      tokens.pop();
    } else {
      break;
    }
  }

  return tokens.join(' ');
}

export function extractCorporateDomain(email: string): string | null {
  const atIdx = email.lastIndexOf('@');
  if (atIdx === -1) return null;
  const domain = email.slice(atIdx + 1).trim().toLowerCase();
  if (!domain || FREE_EMAIL_DOMAINS.has(domain)) {
    return null;
  }
  return domain;
}

export function extractFirstName(fullName: string): string {
  const tokens = fullName.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';

  const first = tokens[0]!;
  const strippedHonorific = first.toLowerCase().replace(/\.$/, '');
  if (tokens.length > 1 && HONORIFICS.has(strippedHonorific)) {
    return tokens[1]!;
  }
  return first;
}

const emptyStringToUndefined = (v: unknown) => {
  if (typeof v === 'string' && v.trim() === '') return undefined;
  return v;
};

const HttpUrlSchema = z
  .string()
  .trim()
  .url('Must be a valid URL starting with http:// or https://')
  .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
    message: 'URL must start with http:// or https://',
  });

export const ContactImportItemSchema = z.object({
  company: z.string().trim().min(1, 'company is required'),
  name: z.string().trim().min(1, 'name is required'),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('email must be a valid email address')
    .refine((email) => {
      const domain = email.split('@')[1] ?? '';
      return !BLOCKED_EMAIL_DOMAINS.has(domain);
    }, 'Placeholder/test email domains are not allowed'),
  role: z.string().trim().min(1, 'role is required'),
  jobUrl: HttpUrlSchema,
  note: z
    .string()
    .trim()
    .min(5, 'note is required (minimum 5 characters) — personalize every referral request'),
  contactTitle: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).optional()),
  linkedinUrl: z.preprocess(emptyStringToUndefined, HttpUrlSchema.optional()),
  timezone: z.preprocess(
    emptyStringToUndefined,
    z
      .string()
      .trim()
      .refine(isValidTimeZone, { message: 'timezone must be a valid IANA timezone (e.g. America/New_York)' })
      .optional()
  ),
  template: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).optional().default('referral-default')),
  resumeVersion: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).optional()),
  priority: z.number().int().min(-10).max(100).optional().default(0),
});

export type ContactImportItem = z.infer<typeof ContactImportItemSchema>;

export interface ValidationErrorDetail {
  index: number;
  email?: string;
  issues: string[];
}

export interface BatchValidationResult {
  validItems: ContactImportItem[];
  errors: ValidationErrorDetail[];
  intraBatchDuplicates: Array<{ index: number; email: string }>;
}

export function validateContactImportBatch(raw: unknown): BatchValidationResult {
  if (!Array.isArray(raw)) {
    throw new Error('Input JSON must be a top-level array of contact objects.');
  }

  const validItems: ContactImportItem[] = [];
  const errors: ValidationErrorDetail[] = [];
  const intraBatchDuplicates: Array<{ index: number; email: string }> = [];
  const seenEmails = new Set<string>();

  raw.forEach((entry, index) => {
    const parsed = ContactImportItemSchema.safeParse(entry);
    if (!parsed.success) {
      const maybeEmail =
        entry && typeof entry === 'object' && 'email' in entry && typeof (entry as { email?: unknown }).email === 'string'
          ? (entry as { email: string }).email
          : undefined;
      errors.push({
        index,
        email: maybeEmail,
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'item'}: ${i.message}`),
      });
      return;
    }

    const item = parsed.data;
    if (seenEmails.has(item.email)) {
      intraBatchDuplicates.push({ index, email: item.email });
      return;
    }
    seenEmails.add(item.email);
    validItems.push(item);
  });

  return {
    validItems,
    errors,
    intraBatchDuplicates,
  };
}
