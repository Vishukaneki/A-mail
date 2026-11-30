import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

const BaseEnvSchema = z.object({
  GMAIL_USER: z.string().trim().email('GMAIL_USER must be a valid email address').optional().or(z.literal('')),
  GMAIL_APP_PASSWORD: z.string().trim().optional().or(z.literal('')),
  DB_PATH: z.string().trim().min(1).default('./data/amail.db'),
  AMAIL_API_TOKEN: z.string().trim().optional().or(z.literal('')),
});

const GmailRequiredEnvSchema = z.object({
  GMAIL_USER: z.string().trim().email('GMAIL_USER must be a valid Gmail address in .env'),
  GMAIL_APP_PASSWORD: z
    .string()
    .trim()
    .transform((val) => val.replace(/[\s-]+/g, ''))
    .refine((val) => val.length >= 16, {
      message: 'GMAIL_APP_PASSWORD must be a 16-character Google App Password in .env',
    }),
  DB_PATH: z.string().trim().min(1).default('./data/amail.db'),
  AMAIL_API_TOKEN: z.string().trim().optional().or(z.literal('')),
});

export type BaseEnv = z.infer<typeof BaseEnvSchema>;
export type GmailEnv = z.infer<typeof GmailRequiredEnvSchema>;

export function loadEnv(options: { requireGmail?: boolean; envPath?: string } = {}): BaseEnv | GmailEnv {
  loadDotenv({ path: options.envPath, quiet: true });

  const raw = {
    GMAIL_USER: process.env.GMAIL_USER,
    GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
    DB_PATH: process.env.DB_PATH || './data/amail.db',
    AMAIL_API_TOKEN: process.env.AMAIL_API_TOKEN,
  };

  if (options.requireGmail) {
    const parsed = GmailRequiredEnvSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid environment configuration:\n${issues}`);
    }
    return parsed.data;
  }

  const parsed = BaseEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
