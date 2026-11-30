import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isValidTimeZone } from '../utils/time.js';

const WeekdaySchema = z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
export type Weekday = z.infer<typeof WeekdaySchema>;

const optionalUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z.string().trim().url().nullable().optional().default(null)
);

export const AppConfigSchema = z.object({
  sender: z.object({
    myName: z.string().trim().min(1, 'sender.myName is required'),
    myRole: z.string().trim().min(1).default('Software Engineer'),
    myLinkedIn: optionalUrl,
    myGithub: optionalUrl,
    myPortfolio: optionalUrl,
    resumeUrl: optionalUrl,
    resumeAttachmentPath: z.string().trim().min(1).nullable().optional().default(null),
    summaryLine: z.string().trim().optional().default(''),
  }),
  limits: z
    .object({
      dailyMax: z.number().int().min(1).max(100).default(12),
      minDelaySeconds: z.number().int().min(10).max(3600).default(120),
      maxDelaySeconds: z.number().int().min(10).max(7200).default(360),
      maxActivePerCompany: z.number().int().min(1).max(20).default(2),
      companyCooldownDays: z.number().int().min(0).max(90).default(7),
      dailyCapTimezone: z
        .string()
        .trim()
        .default('Asia/Kolkata')
        .refine(isValidTimeZone, { message: 'limits.dailyCapTimezone must be a valid IANA timezone' }),
    })
    .refine((l) => l.maxDelaySeconds >= l.minDelaySeconds, {
      message: 'limits.maxDelaySeconds must be >= limits.minDelaySeconds',
      path: ['maxDelaySeconds'],
    }),
  window: z
    .object({
      defaultRecipientTimezone: z
        .string()
        .trim()
        .default('America/New_York')
        .refine(isValidTimeZone, {
          message: 'window.defaultRecipientTimezone must be a valid IANA timezone (e.g. America/New_York)',
        }),
      days: z.array(WeekdaySchema).min(1, 'window.days must include at least one day').default(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']),
      startHour: z.number().int().min(0).max(23).default(7),
      endHour: z.number().int().min(1).max(24).default(11),
    })
    .refine((w) => w.endHour > w.startHour, {
      message: 'window.endHour must be greater than window.startHour',
      path: ['endHour'],
    }),
  followups: z.object({
    maxSteps: z.number().int().min(0).max(2).default(1),
    step1DelayBusinessDays: z.number().int().min(1).max(30).default(4),
    step2DelayBusinessDays: z.number().int().min(1).max(30).default(6),
    oooSnoozeDays: z.number().int().min(1).max(30).default(5),
    syncLookbackDays: z.number().int().min(1).max(30).default(7),
  }),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export function loadConfig(configPath = process.env.AMAIL_CONFIG || './config.json'): AppConfig {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found at ${resolved}. Copy config.example.json to config.json and fill in your details.`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse JSON in ${resolved}: ${(err as Error).message}`);
  }

  const result = AppConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid config.json:\n${issues}`);
  }

  return result.data;
}
