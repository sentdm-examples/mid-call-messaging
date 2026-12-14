import { createHash } from 'node:crypto';
import type { Clock, Store } from './store';

export const HOUR_MS = 3_600_000;

/** Every send, successful or not, counts toward this per call ceiling, so a failing provider cannot be looped on. */
export const MAX_SENDS_PER_CALL = 8;

export interface LimitSettings {
  maxCodesPerCall: number;
  maxCodesPerNumberPerHour: number;
  maxLinksPerCall: number;
  maxLinksPerNumberPerHour: number;
  maxLookupFailuresPerHour: number;
}

/** The hourly failed lookups of all callers together may be this many times the per caller number limit. */
export const GLOBAL_LOOKUP_FACTOR = 5;

export type LimitReason = 'call_codes' | 'number_codes' | 'call_links' | 'number_links' | 'call_sends';

export interface LimitClaim {
  /** Rate rows that give back their place when the text was never sent. */
  refundable: number[];
}

export type LimitResult = { ok: true; claim: LimitClaim } | { ok: false; reason: LimitReason };

const reasonOf = (key: string): LimitReason => {
  if (key.startsWith('num-code:')) return 'number_codes';
  if (key.startsWith('call-link:')) return 'call_links';
  if (key.startsWith('num-link:')) return 'number_links';
  if (key.startsWith('call-send:')) return 'call_sends';
  return 'call_codes';
};

/** Per call and per number ceilings on texts. Each claim is counted in the store in one step. */
export class Limits {
  constructor(
    private readonly store: Store,
    private readonly settings: LimitSettings,
    private readonly clock: Clock,
  ) {}

  /** Takes a place for one code: one of the call's codes, one of the number's hourly codes, and one send. */
  claimCode(callId: string, customerId: string): Promise<LimitResult> {
    return this.claim(
      [
        { key: `call-code:${callId}`, limit: this.settings.maxCodesPerCall, windowMs: null },
        { key: `num-code:${customerId}`, limit: this.settings.maxCodesPerNumberPerHour, windowMs: HOUR_MS },
      ],
      callId,
    );
  }

  /** Takes a place for one link text: one of the call's links, one of the number's hourly links, and one send. */
  claimLink(callId: string, customerId: string): Promise<LimitResult> {
    return this.claim(
      [
        { key: `call-link:${callId}`, limit: this.settings.maxLinksPerCall, windowMs: null },
        { key: `num-link:${customerId}`, limit: this.settings.maxLinksPerNumberPerHour, windowMs: HOUR_MS },
      ],
      callId,
    );
  }

  /**
   * False once the caller number has had too many failed account lookups this hour, or all callers together have.
   * Calls with no caller number share one bucket. The number is hashed, so the table holds no phone numbers.
   */
  async lookupAllowed(callerPhone: string | null): Promise<boolean> {
    const now = this.clock();
    const [own, all] = await Promise.all([this.store.countRates(this.lookupKey(callerPhone), HOUR_MS, now), this.store.countRates('lookup-fail:all', HOUR_MS, now)]);
    return own < this.settings.maxLookupFailuresPerHour && all < this.settings.maxLookupFailuresPerHour * GLOBAL_LOOKUP_FACTOR;
  }

  async recordLookupFailure(callerPhone: string | null): Promise<void> {
    await this.store.claimRates(
      [
        { key: this.lookupKey(callerPhone), limit: Number.MAX_SAFE_INTEGER, windowMs: HOUR_MS },
        { key: 'lookup-fail:all', limit: Number.MAX_SAFE_INTEGER, windowMs: HOUR_MS },
      ],
      this.clock(),
    );
  }

  private lookupKey(callerPhone: string | null): string {
    return `lookup-fail:${callerPhone ? createHash('sha256').update(callerPhone).digest('hex').slice(0, 16) : 'none'}`;
  }

  /** Gives the places back after a text that definitely did not go out. The send counter stays used. */
  release(claim: LimitClaim): Promise<void> {
    return this.store.releaseRates(claim.refundable);
  }

  private async claim(requests: { key: string; limit: number; windowMs: number | null }[], callId: string): Promise<LimitResult> {
    const result = await this.store.claimRates([...requests, { key: `call-send:${callId}`, limit: MAX_SENDS_PER_CALL, windowMs: null }], this.clock());
    if (!result.ok) return { ok: false, reason: reasonOf(result.key) };
    return { ok: true, claim: { refundable: result.ids.slice(0, -1) } };
  }
}
