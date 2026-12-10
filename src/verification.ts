import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'node:crypto';
import type { Clock, Store } from './store';

export type CheckResult =
  | { kind: 'verified' }
  | { kind: 'wrong'; attemptsLeft: number }
  | { kind: 'expired' }
  | { kind: 'locked' }
  | { kind: 'none' };

export interface IssuedCode {
  codeId: string;
  /** The code in clear. It exists only here, for the text sender. Never store, log or show it. */
  code: string;
  expiresAt: number;
}

export type IssueResult = { ok: true; issued: IssuedCode } | { ok: false; reason: 'locked' | 'verified' };

export interface VerificationOptions {
  pepper: string;
  ttlMs: number;
  maxAttempts: number;
  /** Replaces crypto.randomInt in tests. */
  randomInt?: (min: number, max: number) => number;
}

/** The key for the code MAC, derived from the pepper with HKDF so that the pepper itself is never used as a MAC key. Not a password hash: the input is a random 6 digit code that lives for minutes. */
function codeMacKey(pepper: string): Buffer {
  return Buffer.from(hkdfSync('sha256', pepper, 'mid-call-messaging-code-mac-v1', 'mid-call-messaging:code-mac', 32));
}

/** The only value stored for a code: a keyed MAC over the call, the customer and the digits. */
export function codeHash(pepper: string, callId: string, customerId: string, code: string): string {
  return createHmac('sha256', codeMacKey(pepper)).update(`${callId}:${customerId}:${code}`).digest('hex');
}

export class Verification {
  private readonly random: (min: number, max: number) => number;

  constructor(
    private readonly store: Store,
    private readonly options: VerificationOptions,
    private readonly clock: Clock,
  ) {
    this.random = options.randomInt ?? ((min, max) => randomInt(min, max));
  }

  /** Makes a new 6 digit code for the call. The earlier active code stops working. Refused after a lockout or a success. */
  async issue(callId: string, customerId: string): Promise<IssueResult> {
    const latest = await this.store.latestCode(callId);
    if (latest?.status === 'locked') return { ok: false, reason: 'locked' };
    if (await this.store.hasUsedCode(callId, customerId)) return { ok: false, reason: 'verified' };
    const code = String(this.random(0, 1_000_000)).padStart(6, '0');
    const now = this.clock();
    const expiresAt = now + this.options.ttlMs;
    const codeId = await this.store.issueCode({ callId, customerId, hash: codeHash(this.options.pepper, callId, customerId, code), expiresAt }, now);
    return { ok: true, issued: { codeId, code, expiresAt } };
  }

  /** Retires a code whose text was never sent. A code it replaced comes back, because the caller still holds that text. */
  async void(codeId: string): Promise<void> {
    await this.store.voidCode(codeId);
  }

  /** Checks the digits a caller read back against the active code of the call. */
  async check(callId: string, digits: string): Promise<CheckResult> {
    const code = await this.store.latestCode(callId);
    if (!code) return { kind: 'none' };
    if (code.status === 'locked') return { kind: 'locked' };
    if (code.status === 'expired') return { kind: 'expired' };
    if (code.status !== 'active') return { kind: 'none' };
    if (this.clock() >= code.expiresAt) {
      await this.store.transitionCode(code.id, 'active', 'expired');
      return { kind: 'expired' };
    }

    const given = Buffer.from(codeHash(this.options.pepper, callId, code.customerId, digits), 'hex');
    const expected = Buffer.from(code.hash, 'hex');
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return (await this.store.transitionCode(code.id, 'active', 'used')) ? { kind: 'verified' } : { kind: 'none' };
    }

    if ((await this.store.bumpCodeAttempts(code.id)) === null) return { kind: 'none' };
    // The budget is per call: wrong reads add up over every code the call was sent.
    const attemptsLeft = this.options.maxAttempts - (await this.store.callAttempts(callId));
    if (attemptsLeft <= 0) {
      await this.store.transitionCode(code.id, 'active', 'locked');
      return { kind: 'locked' };
    }
    return { kind: 'wrong', attemptsLeft };
  }

  /** True when the caller of this call proved they hold this customer's number. A code used for another customer does not count. */
  isVerified(callId: string, customerId: string): Promise<boolean> {
    return this.store.hasUsedCode(callId, customerId);
  }

  async isLocked(callId: string): Promise<boolean> {
    return (await this.store.latestCode(callId))?.status === 'locked';
  }
}
