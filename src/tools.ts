import { formatMoney } from './customers';
import { isLinkKind, LINK_KIND_NAMES, LINK_KINDS } from './links';
import type { ToolCall, ToolSpec } from './llm';
import type { CallState, Clock, CustomerRecord, Logger, Store } from './store';
import type { RefusalReason, SendOutcome, TextService } from './texts';
import type { Verification } from './verification';

/** How many times in one call the account number and the mobile number may fail to match before the call goes to support. */
export const MAX_IDENTITY_MISMATCHES = 3;

/** At least this many model turns after the caller was identified before the agent may give up on its own. */
export const MIN_TURNS_BEFORE_GIVING_UP = 3;

/** The caller knows the account number and the mobile number on that account. Caller ID is never used. */
export type IdentifiedBy = 'account_and_mobile';

/** The states in which the agent may text the caller. */
const IDENTIFIED_STATES: readonly CallState[] = ['identified', 'awaiting_code', 'verified'];

const ASKS_FOR_A_PERSON = /\b(person|human|agent|representative|someone|somebody|operator|support|talk to|speak to|transfer|connect me)\b/i;
const SAYS_CANNOT_HELP = /\b(cannot|can't|can not|unable to|not able to)\b/i;

/**
 * The state of one call: who the caller is, how far the identity and the verification have got. The rules about what
 * may happen next live here and in the tool executor, not in the prompt.
 */
export class CallContext {
  customer: CustomerRecord | null = null;
  identifiedBy: IdentifiedBy | null = null;
  state: CallState = 'greeting';
  /** Counts changes of state. A correction of the caller's words is applied only when nothing changed since. */
  mutations = 0;
  /** How many times the account number and the mobile number did not match. */
  mismatches = 0;
  /** The account number heard, kept in memory only until the mobile number has been heard. Never logged or stored. */
  pendingAccount: string | null = null;
  /** The last two things the caller said to the model, in memory only, so that a transfer can be checked against them. */
  recentUtterances: string[] = [];
  /** Model turns since the caller was identified. */
  turnsSinceIdentified = 0;
  /** What the model last said to the caller. */
  lastModelText = '';

  private writes: Promise<void> = Promise.resolve();

  constructor(
    readonly callId: string,
    /** The caller ID as E.164, or null when the call has none. It is logged and it keys the lookup limits, and it identifies nobody. */
    readonly callerPhone: string | null,
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly log?: Logger,
  ) {}

  /**
   * Queues a write of this call's record. The writes of one call run one after another and off the voice path, so a
   * slow database does not hold up what the caller hears. A write that fails is logged and the call goes on.
   */
  persist(write: (store: Store) => Promise<unknown>): void {
    this.writes = this.writes
      .then(() => write(this.store))
      .then(
        () => undefined,
        (error: unknown) => this.log?.warn(`Could not save the record of call ${this.callId} (${error instanceof Error ? error.name : 'unknown error'}).`),
      );
  }

  /** Resolves once every queued write has run. Anything that reads or writes this call's rows directly waits for it first. */
  flush(): Promise<void> {
    return this.writes;
  }

  setState(state: CallState): void {
    if (this.state === state) return;
    this.state = state;
    this.mutations++;
    this.persist((store) => store.setCallState(this.callId, state));
  }

  identify(customer: CustomerRecord): void {
    this.customer = customer;
    this.identifiedBy = 'account_and_mobile';
    this.persist((store) => store.setCallCustomer(this.callId, customer.id));
    this.mutations++;
    this.turnsSinceIdentified = 0;
    this.setState('identified');
    this.event('identified', { by: this.identifiedBy });
  }

  /** Remembers what the caller said to the model. `replace` swaps the last one, for a corrected transcript. */
  noteUtterance(text: string, replace = false): void {
    if (replace) this.recentUtterances.pop();
    this.recentUtterances = [...this.recentUtterances, text].slice(-2);
  }

  get isIdentified(): boolean {
    return this.customer !== null && IDENTIFIED_STATES.includes(this.state);
  }

  event(kind: string, detail: Record<string, unknown> = {}): void {
    const at = this.clock();
    this.persist((store) => store.addEvent(this.callId, kind, detail, at));
  }
}

export interface ToolOutcome {
  /** A short plain sentence for the model. It holds no code, no full number and no internal id. */
  text: string;
  isError: boolean;
  /** The conversation carries out a transfer or a hang up. */
  action: 'transfer' | 'end' | null;
  /** Why the call goes to support. */
  reason: string | null;
}

export const TRANSFER_REASONS = ['caller_requested', 'cannot_help'] as const;

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'send_verification_code',
    description:
      'Texts a 6 digit code to the number on file for the identified account. Needed before the bill link, and refused until the caller has been identified. The code goes to the caller\'s phone only. Never ask for a different number.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_link',
    description: 'Texts a link to the number on file. The outage_status link needs an identified caller. The bill link needs a verified caller and is refused otherwise.',
    parameters: {
      type: 'object',
      properties: { kind: { type: 'string', enum: LINK_KIND_NAMES, description: 'Which link to send.' } },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'transfer_to_support',
    description:
      'Transfers the call to the support line. Use caller_requested only when the caller has asked for a person. Use cannot_help only after you have told the caller you cannot help and have tried for several turns. Otherwise keep helping.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', enum: [...TRANSFER_REASONS], description: 'Why the call is transferred.' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'end_call',
    description: 'Ends the call after the caller has no more questions. Say goodbye first.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** What the model may say about an outage, as one plain sentence. */
export function outageSentence(customer: CustomerRecord): string {
  return customer.outageActive ? `There is an outage in the ${customer.outageArea} area.` : `There is no known outage in the ${customer.outageArea} area.`;
}

const ok = (text: string): ToolOutcome => ({ text, isError: false, action: null, reason: null });
const refuse = (text: string): ToolOutcome => ({ text, isError: true, action: null, reason: null });

const REFUSALS: Record<RefusalReason, string> = {
  call_codes: 'No more codes can be sent on this call. Offer to transfer the caller to support.',
  number_codes: 'No more codes can be sent to this number right now. Offer to transfer the caller to support.',
  call_links: 'No more links can be sent on this call. Offer to transfer the caller to support.',
  number_links: 'No more links can be sent to this number right now. Offer to transfer the caller to support.',
  call_sends: 'No more texts can be sent on this call. Offer to transfer the caller to support.',
  locked: 'The caller entered too many wrong codes. Transfer the caller to support.',
  verified: 'The caller is already verified.',
  not_verified: 'The bill link needs a verified caller. Send a verification code first and ask the caller to read it back.',
  unknown_customer: 'The caller is not identified yet. Ask for the account number, then for the mobile number on the account. Send nothing until they match.',
};

const UNAVAILABLE = 'The text could not be sent right now. Apologize and offer to transfer the caller to support.';

export interface ToolBoxOptions {
  store: Store;
  texts: TextService;
  verification: Verification;
}

/** Runs the agent's tools and enforces the rules about identity, verification, transfers and where texts go. */
export class ToolBox {
  readonly specs = TOOL_SPECS;

  constructor(private readonly options: ToolBoxOptions) {}

  async run(ctx: CallContext, call: ToolCall): Promise<ToolOutcome> {
    // The tools read and write rows of this call directly, so the writes queued for the call land first.
    await ctx.flush();
    if (call.error) return refuse(`The tool arguments were not valid. ${call.error}`);
    switch (call.name) {
      case 'send_verification_code':
        return this.sendCode(ctx);
      case 'send_link':
        return this.sendLink(ctx, call.arguments);
      case 'transfer_to_support':
        return this.transfer(ctx, call.arguments);
      case 'end_call':
        return { text: 'The call is ending.', isError: false, action: 'end', reason: null };
      default:
        return refuse('That tool does not exist.');
    }
  }

  /** A transfer on the agent's own initiative is allowed only for a caller who asked, or after the agent gave up for good reason. */
  private transfer(ctx: CallContext, args: Record<string, unknown>): ToolOutcome {
    const reason = args.reason;
    if (reason === 'caller_requested') {
      if (!ctx.recentUtterances.some((words) => ASKS_FOR_A_PERSON.test(words))) {
        ctx.event('transfer_refused', { reason });
        return refuse('The caller has not asked for a person, so do not transfer. Keep helping with the bill or an outage.');
      }
      return { text: 'The caller is being transferred to the support line.', isError: false, action: 'transfer', reason: 'the caller asked for a person' };
    }
    if (reason === 'cannot_help') {
      if (ctx.turnsSinceIdentified < MIN_TURNS_BEFORE_GIVING_UP || !SAYS_CANNOT_HELP.test(ctx.lastModelText)) {
        ctx.event('transfer_refused', { reason });
        return refuse('It is too early to give up. Keep helping, and transfer only after you have told the caller you cannot help and have tried for several turns.');
      }
      return { text: 'The caller is being transferred to the support line.', isError: false, action: 'transfer', reason: 'the agent could not help' };
    }
    return refuse('The reason must be caller_requested or cannot_help.');
  }

  private async sendCode(ctx: CallContext): Promise<ToolOutcome> {
    const { texts, verification } = this.options;
    const customer = ctx.customer;
    if (ctx.state === 'locked') return refuse(REFUSALS.locked);
    if (!customer || !ctx.isIdentified) return refuse(REFUSALS.unknown_customer);
    if (await verification.isVerified(ctx.callId, customer.id)) return refuse(REFUSALS.verified);
    if (await verification.isLocked(ctx.callId)) return refuse(REFUSALS.locked);

    const outcome = await texts.sendCode(ctx.callId, customer.id);
    if (outcome.kind === 'sent' || outcome.kind === 'unconfirmed') {
      ctx.setState('awaiting_code');
      const where = `the number ending in ${outcome.lastTwo}`;
      return ok(
        outcome.kind === 'sent'
          ? `A 6 digit code was texted to ${where}. Ask the caller to read the digits aloud. Do not ask the caller to say the number on file, and never try to guess or repeat the code.`
          : `A 6 digit code was sent to ${where}, but delivery is not confirmed. Ask the caller to read the digits if the text arrives.`,
      );
    }
    return this.failure(outcome);
  }

  private async sendLink(ctx: CallContext, args: Record<string, unknown>): Promise<ToolOutcome> {
    const { texts, verification } = this.options;
    const kind = args.kind;
    if (!isLinkKind(kind)) return refuse(`Unknown link kind. The allowed kinds are ${LINK_KIND_NAMES.join(' and ')}.`);
    const customer = ctx.customer;
    if (ctx.state === 'locked') return refuse(REFUSALS.locked);
    if (!customer || !ctx.isIdentified) return refuse(REFUSALS.unknown_customer);
    if (LINK_KINDS[kind].needs === 'verified' && !(await verification.isVerified(ctx.callId, customer.id))) {
      ctx.event('link_refused', { linkKind: kind, reason: 'not_verified' });
      return refuse(REFUSALS.not_verified);
    }

    const outcome = await texts.sendLink(ctx.callId, customer.id, kind);
    if (outcome.kind === 'sent' || outcome.kind === 'unconfirmed') {
      ctx.mutations++;
      const what = LINK_KINDS[kind].spoken;
      const where = `the number ending in ${outcome.lastTwo}`;
      const balance = kind === 'bill' ? ` The balance due is ${formatMoney(customer.balanceDueCents)}.` : '';
      return ok(outcome.kind === 'sent' ? `The ${what} was texted to ${where}.${balance}` : `The ${what} was sent to ${where}, but delivery is not confirmed.${balance}`);
    }
    return this.failure(outcome);
  }

  private failure(outcome: Exclude<SendOutcome, { kind: 'sent' | 'unconfirmed' }>): ToolOutcome {
    return refuse(outcome.kind === 'refused' ? REFUSALS[outcome.reason] : UNAVAILABLE);
  }
}
