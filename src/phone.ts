/** Phone number helpers: E.164 checks, normalizing what a person typed, and masking for logs and lists. */

const E164 = /^\+[1-9]\d{7,14}$/;

export function isE164(value: unknown): value is string {
  return typeof value === 'string' && E164.test(value);
}

/**
 * Turns a typed or spoken number into E.164, or returns null when it is not a usable number.
 * A ten digit number takes the default country code only when that is +1.
 */
export function normalize(input: unknown, defaultCountry = '+1'): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed === '' || /[^\d\s()+.-]/.test(trimmed) || trimmed.indexOf('+', 1) > 0) return null;
  const digits = trimmed.replace(/\D/g, '');
  let candidate: string;
  if (trimmed.startsWith('+')) candidate = `+${digits}`;
  else if (digits.startsWith('00')) candidate = `+${digits.slice(2)}`;
  else if (defaultCountry === '+1' && digits.length === 10) candidate = `+1${digits}`;
  else if (defaultCountry === '+1' && digits.length === 11 && digits.startsWith('1')) candidate = `+${digits}`;
  else candidate = `${defaultCountry}${digits}`;
  return E164.test(candidate) ? candidate : null;
}

/** `+14155550123` becomes `+1415***0123`. Anything that is not a full number becomes `***`. */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone || !isE164(phone)) return '***';
  return `${phone.slice(0, 5)}***${phone.slice(-4)}`;
}

export function lastFour(phone: string): string {
  return phone.replace(/\D/g, '').slice(-4);
}

export function lastTwo(phone: string): string {
  return phone.replace(/\D/g, '').slice(-2);
}
