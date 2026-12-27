import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';

/**
 * One phone rule for the whole API, for every country.
 *
 * Registration accepted anything 7-20 characters and the workshop checkout
 * anything 6-24, so a 15-digit number passed both. Rather than hand-keep a list
 * of dial codes and digit counts, this defers to libphonenumber's metadata,
 * which knows the valid national number lengths for each country.
 *
 * Numbers are stored in E.164 (+<country><national>), so the unique index on
 * users.phone sees one spelling of a number instead of several.
 */

export const PHONE_ERROR =
  'Enter a valid phone number, including its country code (for example +91 98765 43210).';

/**
 * Parses a number that already carries its country code. Returns null when it
 * is not a real, dialable number for that country — wrong length included.
 */
function parse(raw: string) {
  const value = raw.trim();
  // Without a leading + there is no country, and guessing one would silently
  // accept a number for the wrong place.
  if (!value.startsWith('+')) return null;
  const parsed = parsePhoneNumberFromString(value);
  return parsed?.isValid() ? parsed : null;
}

export function isValidPhone(raw: string): boolean {
  return parse(raw) !== null;
}

/** Canonical E.164 form. Returns the input unchanged when it does not parse. */
export function normalizePhone(raw: string): string {
  return parse(raw)?.number ?? raw.trim();
}

/** Validates, then stores the number in canonical E.164 form. */
export const phoneSchema = z
  .string()
  .trim()
  .refine(isValidPhone, { message: PHONE_ERROR })
  .transform(normalizePhone);
