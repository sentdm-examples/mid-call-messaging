import { createHmac, timingSafeEqual } from 'node:crypto';
import { deriveSecret, isLoopbackHost } from './config';
import type { CustomerRecord } from './store';

/** What a caller must have proved before a link of this kind can be texted. */
export type LinkNeed = 'account' | 'verified';

export interface LinkKindInfo {
  path: string;
  needs: LinkNeed;
  /** A phrase the agent can say, as in "I texted you the outage status link". */
  spoken: string;
  /** What the text calls the link, as in "here is your bill summary from Brightline Fiber". */
  label: string;
}

/** The allowlist. The model picks a key of this table and never writes a URL. */
export const LINK_KINDS = {
  outage_status: { path: '/outage', needs: 'account', spoken: 'outage status link', label: 'outage status page' },
  bill: { path: '/billing', needs: 'verified', spoken: 'bill link', label: 'bill summary' },
} as const satisfies Record<string, LinkKindInfo>;

export type LinkKind = keyof typeof LINK_KINDS;

export const LINK_KIND_NAMES = Object.keys(LINK_KINDS) as LinkKind[];

export function isLinkKind(value: unknown): value is LinkKind {
  return typeof value === 'string' && Object.hasOwn(LINK_KINDS, value);
}

const TOKEN_VERSION = 'v1';
const TOKEN_MAX_CHARS = 300;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The MAC key for bill tokens: its own HKDF key from the link secret, so no other use of that secret can forge a token. */
function billKey(secret: string): Buffer {
  return Buffer.from(deriveSecret(secret, 'bill-link'), 'hex');
}

const sign = (secret: string, signed: string): Buffer => createHmac('sha256', billKey(secret)).update(signed).digest();

/**
 * A signed, expiring capability for one customer's bill: `v1.<customer id>.<expiry in seconds>.<signature>`, all url
 * safe. Whoever holds the token can open that bill until it expires, and nothing else. The expiry is rounded up to the
 * next whole second.
 */
export function createBillToken(customerId: string, secret: string, nowMs: number, ttlMs: number): string {
  const expires = Math.ceil((nowMs + ttlMs) / 1000);
  const signed = `${TOKEN_VERSION}.${Buffer.from(customerId, 'utf8').toString('base64url')}.${expires}`;
  return `${signed}.${sign(secret, signed).toString('base64url')}`;
}

/**
 * Returns the customer a bill token was made for, or null for anything that is malformed, altered, signed with another
 * secret, over long or expired (a token is no longer valid from the second it names). It never throws.
 */
export function verifyBillToken(token: string, secret: string, nowMs: number): { customerId: string } | null {
  try {
    if (typeof token !== 'string' || token.length === 0 || token.length > TOKEN_MAX_CHARS) return null;
    const parts = token.split('.');
    if (parts.length !== 4) return null;
    const [version, idPart, expiresPart, signaturePart] = parts as [string, string, string, string];
    if (version !== TOKEN_VERSION || !BASE64URL.test(idPart) || !/^\d{1,12}$/.test(expiresPart) || !BASE64URL.test(signaturePart)) return null;
    const given = Buffer.from(signaturePart, 'base64url');
    const expected = sign(secret, `${version}.${idPart}.${expiresPart}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    if (!Number.isFinite(nowMs) || nowMs >= Number(expiresPart) * 1000) return null;
    const customerId = Buffer.from(idPart, 'base64url').toString('utf8');
    if (customerId === '' || Buffer.from(customerId, 'utf8').toString('base64url') !== idPart) return null;
    return { customerId };
  } catch {
    return null;
  }
}

export interface SampleBill {
  /** First name and last initial, as in "Elena B.". */
  holder: string;
  planName: string;
  /** The last four digits of the account number. */
  accountEnding: string;
  /** ISO date, the first day of the current UTC month. */
  statementDate: string;
  /** ISO date, 14 days after the statement date. */
  dueDate: string;
  lines: { label: string; amount: string }[];
  amountDue: string;
}

/** The monthly charge by plan name, in cents. Any other plan costs the default. */
const PLAN_PRICES_CENTS: Record<string, number> = { 'Fiber 300': 4999, 'Fiber 500': 6499, 'Fiber 1 Gig': 7999 };
const DEFAULT_PLAN_PRICE_CENTS = 5999;
const DUE_AFTER_DAYS = 14;

/** Cents as `64.99`, with a minus sign for a credit, and no currency symbol. */
function amount(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const whole = Math.abs(cents);
  return `${sign}${Math.floor(whole / 100)}.${String(whole % 100).padStart(2, '0')}`;
}

/**
 * A sample bill for the page the bill link opens. It is built from the customer's plan and balance only, and holds no
 * phone number, no full account number and no address.
 */
export function sampleBill(customer: CustomerRecord, nowMs: number): SampleBill {
  const [first = '', ...rest] = customer.name.trim().split(/\s+/);
  const last = rest.at(-1);
  const now = new Date(nowMs);
  const statement = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const due = new Date(statement.getTime() + DUE_AFTER_DAYS * 86_400_000);
  const planCents = PLAN_PRICES_CENTS[customer.plan] ?? DEFAULT_PLAN_PRICE_CENTS;
  return {
    holder: last ? `${first} ${last.charAt(0).toUpperCase()}.` : first,
    planName: customer.plan,
    accountEnding: customer.accountNumber.slice(-4),
    statementDate: statement.toISOString().slice(0, 10),
    dueDate: due.toISOString().slice(0, 10),
    lines: [
      { label: customer.plan, amount: amount(planCents) },
      { label: 'Other charges and credits', amount: amount(customer.balanceDueCents - planCents) },
    ],
    amountDue: amount(customer.balanceDueCents),
  };
}

/**
 * The address a text carries. The bill link holds a signed token that expires after `linkTtlMs`. The outage link is a
 * public page and carries nothing about the caller.
 */
export function buildLink(
  kind: LinkKind,
  customer: CustomerRecord,
  config: { linkBaseUrl: string; linkSecret: string; linkTtlMs: number },
  nowMs: number,
): string {
  const url = new URL(`${config.linkBaseUrl}${LINK_KINDS[kind].path}`);
  if (kind === 'bill') url.searchParams.set('t', createBillToken(customer.id, config.linkSecret, nowMs, config.linkTtlMs));
  return url.toString();
}

export type LinkBaseKind = 'example' | 'loopback' | 'real';

const RESERVED_SUFFIXES = ['.example', '.test', '.invalid'];
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];

/**
 * Tells whether a link address is one a customer could open. An address on a name reserved for examples leads nowhere, and
 * a loopback or `.local` address works only on the machine or network that runs the app.
 */
export function linkBaseKind(config: { linkBaseUrl: string }): LinkBaseKind {
  let host: string;
  try {
    host = new URL(config.linkBaseUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return 'example';
  }
  if (host === 'example' || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix)) || RESERVED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) return 'example';
  if (isLoopbackHost(host) || host.endsWith('.local') || host.endsWith('.localhost')) return 'loopback';
  return 'real';
}
