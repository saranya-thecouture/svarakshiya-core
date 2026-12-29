import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('svarakshiya-assets'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  VIDEO_STREAM_PROVIDER: z.enum(['local', 'bunny']).optional(),
  ALLOW_STAGE_BUNNY_STREAM: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  VERCEL_ENV: z.enum(['production', 'preview', 'development']).optional(),
  BUNNY_STREAM_LIBRARY_ID: z.string().optional(),
  BUNNY_STREAM_API_KEY: z.string().optional(),
  BUNNY_STREAM_TOKEN_KEY: z.string().optional(),
  BUNNY_STREAM_CDN_HOSTNAME: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  MAIL_PROVIDER: z.enum(['smtp', 'console']).default('console'),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM_DEFAULT: z.string().default('info@svarakshiya.com'),
  APP_PUBLIC_URL: z.string().default('http://localhost:5173'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  WORKSHOP_WHATSAPP_URL: z.string().optional(),
  /**
   * Who is allowed to tell us the client's IP via X-Forwarded-For.
   *
   * Rate limiting is per IP, so this is load-bearing: with no proxy trusted,
   * every request behind nginx reports the proxy's own address and the whole
   * internet shares one bucket — the first attacker locks everyone out. Trust
   * it too widely and a client can forge the header and get a bucket each.
   *
   * "loopback" is right for this deployment: nginx runs on the same box, so
   * only a request arriving from 127.0.0.1 may claim an IP on someone's
   * behalf. Takes any proxy-addr value ("false", a CIDR, a comma-separated
   * list) if that ever changes.
   */
  TRUST_PROXY: z.string().default('loopback'),
  /**
   * How a signup confirmation code reaches the person. The flow itself is the
   * same everywhere, so it is exercised in every environment rather than only
   * in production.
   *
   *   email  - random code, only its hash is kept, delivered by the mail
   *            provider. The default, and the only mode production may use.
   *   stored - random code, kept in plain text on the row as well, so it can be
   *            read from the database. For a shared test environment: the code
   *            is still unguessable, and reading it needs database access.
   *   static - one fixed code accepted for every signup. A deliberate backdoor
   *            for local work, refused unless NODE_ENV is development or test.
   */
  SIGNUP_OTP_DELIVERY: z.enum(['email', 'stored', 'static']).optional(),
  SIGNUP_OTP_STATIC_CODE: z
    .string()
    .regex(/^\d{6}$/, 'SIGNUP_OTP_STATIC_CODE must be exactly 6 digits')
    .default('000000'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

/**
 * Each environment already declares what it is, so the sensible delivery
 * follows from NODE_ENV and nothing extra has to be set to work locally.
 * SIGNUP_OTP_DELIVERY overrides it where an environment wants something else —
 * a developer pointing at a real mailbox, say.
 */
const DELIVERY_BY_ENV = {
  development: 'static',
  test: 'static',
  staging: 'stored',
  production: 'email',
} as const;

const signupOtpDelivery = parsed.data.SIGNUP_OTP_DELIVERY ?? DELIVERY_BY_ENV[parsed.data.NODE_ENV];

export const env = { ...parsed.data, SIGNUP_OTP_DELIVERY: signupOtpDelivery };

// A fixed code lets anyone confirm any address, so it is refused anywhere that
// is not a developer's own machine. This is a boot failure rather than a
// warning on purpose: a server that silently accepted a known code would be
// worse than one that will not start. It is the backstop for an environment
// that sets the override by hand; the mapping above never reaches it.
if (signupOtpDelivery === 'static' && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
  console.error(
    `SIGNUP_OTP_DELIVERY=static is only allowed when NODE_ENV is development or test (it is "${env.NODE_ENV}"). Use "stored" for a shared test environment.`,
  );
  process.exit(1);
}

// Allowed, because the code stays random and reading it needs database access,
// but it is not what production should be doing.
if (signupOtpDelivery === 'stored' && env.NODE_ENV === 'production') {
  console.warn(
    'SIGNUP_OTP_DELIVERY=stored keeps confirmation codes in plain text. Use "email" in production.',
  );
}
