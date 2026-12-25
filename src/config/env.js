import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
// Tests set their own values, so they can never touch the database named in .env.
if (process.env.NODE_ENV !== 'test' && existsSync(envFile)) process.loadEnvFile(envFile);

const secret = z.string().min(32, 'must be at least 32 characters');
const optional = z
  .string()
  .optional()
  .transform((v) => v || undefined);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    MONGODB_URI: z
      .string()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// address'),
    MONGODB_DB: z.string().min(1).default('paani_alert'),
    JWT_ACCESS_SECRET: secret,
    JWT_REFRESH_SECRET: secret,
    CODE_SECRET: secret,
    COOKIE_DOMAIN: optional,
    APP_URL: z.url().default('http://localhost:5173'),
    API_URL: optional.pipe(z.url().optional()),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    EMAIL_PROVIDER: z.enum(['console', 'smtp']).default('console'),
    /** The mail account. For Gmail the password is an "app password", not the normal one. */
    EMAIL_NAME: z.email('must be an email address').optional(),
    EMAIL_PASSWORD: optional,
    /** What people see as the sender. Left out, it is "Paani Alert" and the account's address. */
    EMAIL_FROM: z
      .string()
      .regex(/^[^<>\r\n]*<?[^\s<>@]+@[^\s<>@]+>?$/, 'must look like Paani Alert <a@example.com>')
      .optional(),
    SMTP_HOST: z.string().default('smtp.gmail.com'),
    SMTP_PORT: z.coerce.number().int().default(587),
    OFFICIAL_RATE_1000: z.coerce.number().int().positive().default(1560),
    POOL_RADIUS_M: z.coerce.number().int().positive().default(500),
    OWNER_TIMEOUT_MIN: z.coerce.number().int().positive().default(30),
    DNS_SERVERS: optional,
    SUPPORT_PHONE: z.string().default('021-0000000'),
    timezone: z.string().default('Asia/Karachi'),
    SENTRY_DSN: optional,
    LOG_LEVEL: z.string().default('info'),
  })
  .superRefine((v, ctx) => {
    const issue = (path, message) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.EMAIL_PROVIDER === 'smtp') {
      for (const name of ['EMAIL_NAME', 'EMAIL_PASSWORD'])
        if (!v[name]) issue(name, 'is required when EMAIL_PROVIDER is smtp');
    }
    if (v.NODE_ENV === 'production' && v.EMAIL_PROVIDER === 'console')
      issue('EMAIL_PROVIDER', 'production needs smtp');
    // Buttons in emails lead here, so a local address would reach nobody.
    if (v.NODE_ENV === 'production' && /^https?:\/\/(localhost|127\.)/.test(v.APP_URL))
      issue('APP_URL', 'must be the public address of the website');
  });

/** @param {Record<string, string | undefined>} source */
export function parseEnv(source) {
  // An empty line in .env means "not set".
  const filled = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = schema.safeParse(filled);
  if (result.success) return Object.freeze(result.data);
  // Names and reasons only: never echo a value, because most of these are secrets.
  const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  const error = new Error(
    `Check the backend settings (.env, or the host's environment variables). These need fixing:\n${problems.join('\n')}`,
  );
  error.name = 'SettingsError';
  throw error;
}

export const env = parseEnv(process.env);
export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
/** Vercel sets this. Nothing keeps running there between requests. */
export const isServerless = Boolean(process.env.VERCEL);
