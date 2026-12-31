import { setTimeout as wait } from 'node:timers/promises';
import { firstName } from './customers';
import { buildLink, LINK_KINDS, type LinkKind } from './links';
import type { LimitClaim, LimitReason, Limits } from './limits';
import { type Messenger, MessengerError, type TextRequest } from './messenger-types';
import { maskPhone } from './phone';
import type { Clock, CustomerRecord, Logger, Store, TextKind } from './store';
import type { Verification } from './verification';

/** The variables of the account link template, by name. */
export const LINK_PARAMETERS = { name: 'customer_name', label: 'link_label', business: 'business_name', link: 'link' } as const;

export type RefusalReason = LimitReason | 'locked' | 'verified' | 'not_verified' | 'unknown_customer';

/** What happened to one text, in terms the agent tools can speak about. No code, number or id is in it. */
export type SendOutcome =
  | { kind: 'sent'; lastTwo: string }
  /** Every try failed in a way that may still have reached Sent, so the text may or may not arrive. */
  | { kind: 'unconfirmed'; lastTwo: string }
  | { kind: 'refused'; reason: RefusalReason }
  | { kind: 'failed'; cause: string };

export interface TextServiceOptions {
  messenger: Messenger;
  store: Store;
  limits: Limits;
  verification: Verification;
  templates: { verificationCode: string; accountLink: string };
  verificationParams: string[];
  businessName: string;
  linkBaseUrl: string;
  linkSecret: string;
  /** How long the bill link in a text stays valid, in milliseconds. */
  linkTtlMs: number;
  clock: Clock;
  log: Logger;
  /** Waits between tries of an unconfirmed send. Tests pass a recording stub. */
  sleep?: (ms: number) => Promise<void>;
  /** How many times one text is sent under its idempotency key before the outcome stays unconfirmed. */
  maxTries?: number;
  /** The longest one text may spend on retries, so that a slow Sent does not leave the caller waiting. Tries already under way finish. */
  maxSendMs?: number;
}

const BACKOFF_MS = 300;

/** What one send took before its text left: the limit places and, for a code, the code itself. */
interface Held {
  claim: LimitClaim;
  codeId: string | null;
  /** True from the start of a request until Sent definitely rejects it. */
  mayHaveLeft: boolean;
}

const describe = (error: unknown): { reason: string; ambiguous: boolean; cause: string } => {
  if (error instanceof MessengerError) {
    return { reason: `${error.kind}${error.code ? ` ${error.code}` : ''}: ${error.message}`, ambiguous: error.ambiguous, cause: error.kind };
  }
  return { reason: 'unknown: the send failed with an unexpected error', ambiguous: true, cause: 'unknown' };
};

/**
 * Sends the code and the link under the rules. The recipient is always the number on file for the customer: no method
 * takes a number, so a caller cannot redirect a text. Nothing here throws to the caller.
 */
export class TextService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxTries: number;
  private readonly maxSendMs: number;

  constructor(private readonly options: TextServiceOptions) {
    this.sleep = options.sleep ?? wait;
    this.maxTries = options.maxTries ?? 3;
    this.maxSendMs = options.maxSendMs ?? 15_000;
  }

  /** Issues a code and texts it. The code leaves this method only inside the request to the messenger. */
  async sendCode(callId: string, customerId: string): Promise<SendOutcome> {
    const { store, limits, verification } = this.options;
    let held: Held | null = null;
    try {
      const customer = await store.getCustomer(customerId);
      if (!customer) return { kind: 'refused', reason: 'unknown_customer' };
      if (await verification.isVerified(callId, customer.id)) return { kind: 'refused', reason: 'verified' };
      if (await verification.isLocked(callId)) return { kind: 'refused', reason: 'locked' };

      const claim = await limits.claimCode(callId, customer.id);
      if (!claim.ok) {
        await store.addEvent(callId, 'limit_reached', { which: claim.reason }, this.options.clock());
        return { kind: 'refused', reason: claim.reason };
      }
      held = { claim: claim.claim, codeId: null, mayHaveLeft: false };
      const issue = await verification.issue(callId, customer.id);
      if (!issue.ok) {
        await this.giveBack(held);
        return { kind: 'refused', reason: issue.reason };
      }
      held.codeId = issue.issued.codeId;

      const sequence = (await store.countTexts(callId, 'code', null)) + 1;
      const outcome = await this.deliver({
        callId,
        customer,
        kind: 'code',
        linkKind: null,
        template: this.options.templates.verificationCode,
        parameters: Object.fromEntries(this.options.verificationParams.map((name) => [name, issue.issued.code])),
        idempotencyKey: `mcm-${callId}-code-${sequence}`,
        held,
      });
      if (outcome.kind === 'failed') await this.giveBack(held);
      await store.addEvent(callId, 'code_sent', { to: maskPhone(customer.phone), outcome: outcome.kind, ...(outcome.kind === 'failed' ? { cause: outcome.cause } : {}) }, this.options.clock());
      return outcome;
    } catch (error) {
      this.options.log.warn(`Sending a code failed on call ${callId}: ${error instanceof Error ? error.name : 'unknown error'}`);
      await this.giveBackUnsent(callId, held);
      return { kind: 'failed', cause: 'internal' };
    }
  }

  /** Texts a link of an allowed kind. A kind that needs a verified caller is refused before anything is sent. */
  async sendLink(callId: string, customerId: string, kind: LinkKind): Promise<SendOutcome> {
    const { store, limits, verification } = this.options;
    let held: Held | null = null;
    try {
      const customer = await store.getCustomer(customerId);
      if (!customer) return { kind: 'refused', reason: 'unknown_customer' };
      if (LINK_KINDS[kind].needs === 'verified' && !(await verification.isVerified(callId, customer.id))) {
        await store.addEvent(callId, 'link_refused', { linkKind: kind, reason: 'not_verified' }, this.options.clock());
        return { kind: 'refused', reason: 'not_verified' };
      }

      const claim = await limits.claimLink(callId, customer.id);
      if (!claim.ok) {
        await store.addEvent(callId, 'limit_reached', { which: claim.reason }, this.options.clock());
        return { kind: 'refused', reason: claim.reason };
      }
      held = { claim: claim.claim, codeId: null, mayHaveLeft: false };

      const sequence = (await store.countTexts(callId, 'link', kind)) + 1;
      const outcome = await this.deliver({
        callId,
        customer,
        kind: 'link',
        linkKind: kind,
        template: this.options.templates.accountLink,
        parameters: {
          [LINK_PARAMETERS.name]: firstName(customer),
          [LINK_PARAMETERS.label]: LINK_KINDS[kind].label,
          [LINK_PARAMETERS.business]: this.options.businessName,
          [LINK_PARAMETERS.link]: buildLink(kind, customer, this.options, this.options.clock()),
        },
        idempotencyKey: `mcm-${callId}-link-${kind}-${sequence}`,
        held,
      });
      if (outcome.kind === 'failed') await this.giveBack(held);
      await store.addEvent(callId, 'link_sent', { linkKind: kind, to: maskPhone(customer.phone), outcome: outcome.kind, ...(outcome.kind === 'failed' ? { cause: outcome.cause } : {}) }, this.options.clock());
      return outcome;
    } catch (error) {
      this.options.log.warn(`Sending a link failed on call ${callId}: ${error instanceof Error ? error.name : 'unknown error'}`);
      await this.giveBackUnsent(callId, held);
      return { kind: 'failed', cause: 'internal' };
    }
  }

  /** Voids the code, which brings back the one it replaced, and frees the limit places. Safe to run twice. */
  private async giveBack(held: Held): Promise<void> {
    if (held.codeId) await this.options.verification.void(held.codeId);
    await this.options.limits.release(held.claim);
  }

  /** Cleans up after an unexpected error. A text that may have left keeps its code and its places. */
  private async giveBackUnsent(callId: string, held: Held | null): Promise<void> {
    if (!held || held.mayHaveLeft) return;
    try {
      await this.giveBack(held);
    } catch (error) {
      this.options.log.warn(`Undoing an unsent text failed on call ${callId}: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
  }

  /**
   * Sends one text. A failure that may have reached Sent is retried under the same idempotency key, so a text that
   * did go out is not sent twice. A definite rejection stops at once: the next send gets the next number.
   */
  private async deliver(input: {
    callId: string;
    customer: CustomerRecord;
    kind: TextKind;
    linkKind: LinkKind | null;
    template: string;
    parameters: Record<string, string>;
    idempotencyKey: string;
    held: Held;
  }): Promise<SendOutcome> {
    const { store, messenger, clock, log } = this.options;
    const lastTwo = input.customer.phone.slice(-2);
    const request: TextRequest = {
      to: input.customer.phone,
      template: input.template,
      parameters: input.parameters,
      idempotencyKey: input.idempotencyKey,
    };

    const started = clock();
    for (let attempt = 1; attempt <= this.maxTries; attempt++) {
      await store.beginText(
        { callId: input.callId, kind: input.kind, linkKind: input.linkKind, toMasked: maskPhone(input.customer.phone), template: input.template, idempotencyKey: input.idempotencyKey },
        clock(),
      );
      try {
        input.held.mayHaveLeft = true;
        const accepted = await messenger.sendText(request);
        await store.finishText(input.idempotencyKey, { status: 'accepted', messageId: accepted.messageId });
        return { kind: 'sent', lastTwo };
      } catch (error) {
        const failure = describe(error);
        log.warn(`A ${input.kind} text on call ${input.callId} failed (${failure.cause}, ${failure.ambiguous ? 'unconfirmed' : 'rejected'}).`);
        if (!failure.ambiguous) {
          input.held.mayHaveLeft = false;
          await store.finishText(input.idempotencyKey, { status: 'failed', reason: failure.reason });
          return { kind: 'failed', cause: failure.cause };
        }
        await store.finishText(input.idempotencyKey, { status: 'unconfirmed', reason: failure.reason });
        if (attempt < this.maxTries && clock() - started < this.maxSendMs) await this.sleep(BACKOFF_MS * attempt);
        else break;
      }
    }
    return { kind: 'unconfirmed', lastTwo };
  }
}
