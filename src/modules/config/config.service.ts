import { and, eq, isNull } from 'drizzle-orm';
import { BRAND_NAME } from '../../config/brand.js';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { appPreferences, featureFlags, templates } from '../../db/schema.js';

export type TypedConfigValue = string | number | boolean | Record<string, unknown> | unknown[];

interface CachedConfig {
  flags: Record<string, TypedConfigValue>;
  preferences: Record<string, TypedConfigValue>;
  expiresAt: number;
}

const CACHE_TTL_MS = 30_000;
let configCache: CachedConfig | null = null;

export function parseTypedValue(raw: string, valueType: string): TypedConfigValue {
  if (valueType === 'boolean') {
    return raw.trim().toLowerCase() === 'true';
  }
  if (valueType === 'number') {
    const num = Number(raw);
    return Number.isFinite(num) ? num : 0;
  }
  if (valueType === 'json') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return raw;
    }
  }
  return raw;
}

export function invalidateConfigCache(): void {
  configCache = null;
}

export async function getRuntimeConfig(): Promise<{
  flags: Record<string, TypedConfigValue>;
  preferences: Record<string, TypedConfigValue>;
}> {
  if (configCache && configCache.expiresAt > Date.now()) {
    return { flags: configCache.flags, preferences: configCache.preferences };
  }

  const [flagRows, prefRows] = await Promise.all([
    db.select().from(featureFlags),
    db.select().from(appPreferences),
  ]);

  const flags: Record<string, TypedConfigValue> = {
    dm_enabled: true,
    support_chat_enabled: true,
    course_resources_enabled: false,
    signup_otp_required: false,
  };
  for (const row of flagRows) {
    flags[row.key] = parseTypedValue(row.value, row.valueType);
  }

  const preferences: Record<string, TypedConfigValue> = {
    email_from_address: env.MAIL_FROM_DEFAULT,
    email_from_name: BRAND_NAME,
    registration_email_template_key: 'email_registration_welcome',
    purchase_email_template_key: 'email_purchase_success',
    support_contact_email: env.MAIL_FROM_DEFAULT,
    workshop_kurti_price_inr: 199,
    workshop_blouse_price_inr: 1999,
  };
  for (const row of prefRows) {
    preferences[row.key] = parseTypedValue(row.value, row.valueType);
  }

  configCache = {
    flags,
    preferences,
    expiresAt: Date.now() + CACHE_TTL_MS,
  };

  return { flags, preferences };
}

export async function isFeatureEnabled(key: string, fallback = true): Promise<boolean> {
  const { flags } = await getRuntimeConfig();
  const val = flags[key];
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return fallback;
}

export async function getPreferenceString(key: string, fallback: string): Promise<string> {
  const { preferences } = await getRuntimeConfig();
  const val = preferences[key];
  if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

export async function getActiveTemplateByKey(key: string) {
  const [row] = await db
    .select()
    .from(templates)
    .where(and(eq(templates.key, key), eq(templates.isActive, true), isNull(templates.deletedAt)))
    .limit(1);
  return row ?? null;
}
