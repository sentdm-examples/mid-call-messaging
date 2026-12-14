/** Milliseconds since the epoch. Every module takes one, so tests control time. */
export type Clock = () => number;

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/** Replaces every run of five or more digits, so a code or an account number cannot reach a log line. A masked number keeps its four digit parts. */
export const redactDigits = (text: string): string => text.replace(/\d{5,}/g, '[digits]');

/** Writes to the console, with long digit runs redacted. */
export const consoleLogger: Logger = {
  info: (message) => console.log(redactDigits(message)),
  warn: (message) => console.warn(redactDigits(message)),
};
export const systemClock: Clock = () => Date.now();

export type CallState =
  | 'greeting'
  | 'awaiting_account'
  | 'confirming_account'
  | 'awaiting_mobile'
  | 'confirming_mobile'
  | 'identified'
  | 'awaiting_code'
  | 'verified'
  | 'locked';
export type CodeStatus = 'active' | 'used' | 'expired' | 'locked' | 'superseded' | 'void';
export type TextKind = 'code' | 'link';

export interface CustomerRecord {
  id: string;
  name: string;
  accountNumber: string;
  /** E.164, the number on file. */
  phone: string;
  plan: string;
  outageArea: string;
  outageActive: boolean;
  balanceDueCents: number;
}

export interface CodeRow {
  id: string;
  callId: string;
  customerId: string;
  hash: string;
  expiresAt: number;
  attempts: number;
  status: CodeStatus;
  createdAt: number;
}

export interface CallRow {
  id: string;
  sessionId: string;
  callerMasked: string | null;
  customerId: string | null;
  customerName: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  state: CallState;
  transferred: boolean;
  flaggedReason: string | null;
}

export interface CallEvent {
  id: number;
  kind: string;
  detail: Record<string, unknown>;
  at: string;
}

export interface TextRow {
  id: number;
  callId: string;
  kind: TextKind;
  linkKind: string | null;
  toMasked: string;
  template: string;
  messageId: string | null;
  status: string;
  price: number | null;
  reason: string | null;
  attempts: number;
  idempotencyKey: string;
  createdAt: string;
}

export interface CallDetail extends CallRow {
  events: CallEvent[];
  texts: TextRow[];
}

export interface Summary {
  calls: number;
  callsLast24h: number;
  activeCalls: number;
  transferred: number;
  flagged: number;
  codesSent: number;
  codesVerified: number;
  linksSent: number;
  textsDelivered: number;
  textsFailed: number;
}

export interface RateRequest {
  key: string;
  limit: number;
  /** Counts rows newer than now minus this many milliseconds. Null counts every row. */
  windowMs: number | null;
}

export type RateClaim = { ok: true; ids: number[] } | { ok: false; key: string };

export interface BeginText {
  callId: string;
  kind: TextKind;
  linkKind: string | null;
  toMasked: string;
  template: string;
  idempotencyKey: string;
}

/** Statuses a text never leaves. A text in one of them is not polled again. */
export const FINAL_TEXT_STATUSES = ['delivered', 'read', 'failed', 'undelivered', 'rejected', 'blocked', 'cancelled'] as const;

export interface PendingText {
  messageId: string;
  status: string;
}

/** Everything the app keeps: customers, calls with their timelines, codes, texts, limit counters and webhook ids. Every method is async, because the data may live in Postgres. */
export interface Store {
  upsertCustomer(customer: CustomerRecord): Promise<void>;
  /** Makes exactly these customers reachable. Customers that are not in the list become inactive, and no lookup finds them. */
  replaceCustomers(customers: CustomerRecord[]): Promise<void>;
  /** Lookups find active customers only. */
  getCustomer(id: string): Promise<CustomerRecord | null>;
  findCustomerByPhone(phone: string): Promise<CustomerRecord | null>;
  findCustomerByAccount(accountNumber: string): Promise<CustomerRecord | null>;
  listCustomers(): Promise<CustomerRecord[]>;

  /** Records a call once. A second start for the same call id changes nothing. */
  startCall(input: { id: string; sessionId: string; callerMasked: string | null }, now: number): Promise<void>;
  setCallCustomer(callId: string, customerId: string): Promise<void>;
  setCallState(callId: string, state: CallState): Promise<void>;
  flagCall(callId: string, reason: string): Promise<void>;
  markTransferred(callId: string): Promise<void>;
  /** The first end wins: a later call does not change the reason. */
  endCall(callId: string, reason: string, now: number): Promise<void>;
  /** Adds a timeline entry. String values in the detail have long digit runs redacted. */
  addEvent(callId: string, kind: string, detail: Record<string, unknown>, now: number): Promise<void>;
  listCalls(options?: { limit?: number; offset?: number }): Promise<CallRow[]>;
  getCall(id: string): Promise<CallDetail | null>;
  summary(now: number): Promise<Summary>;

  /** Starts a new code for the call and retires the active one, in one step. Returns the code id. */
  issueCode(input: { callId: string; customerId: string; hash: string; expiresAt: number }, now: number): Promise<string>;
  /** The newest code of the call that was not voided. */
  latestCode(callId: string): Promise<CodeRow | null>;
  /** Adds one wrong attempt to an active code and returns the new count, or null when the code is no longer active. */
  bumpCodeAttempts(codeId: string): Promise<number | null>;
  /** Moves a code from one status to another only if it still has the first one. */
  transitionCode(codeId: string, from: CodeStatus, to: CodeStatus): Promise<boolean>;
  /** True when a code of this call was used for this customer. */
  hasUsedCode(callId: string, customerId: string): Promise<boolean>;
  /** The wrong attempts added up over every code of the call. */
  callAttempts(callId: string): Promise<number>;
  /** Retires a code whose text was never sent. The code it replaced, if any, becomes active again. */
  voidCode(codeId: string): Promise<boolean>;

  /** Counts and records all requests together, or none of them. */
  claimRates(requests: RateRequest[], now: number): Promise<RateClaim>;
  releaseRates(ids: number[]): Promise<void>;
  /** How many claims of the key are newer than the window, without taking one. */
  countRates(key: string, windowMs: number, now: number): Promise<number>;

  /** Creates the text row, or counts one more send attempt when the idempotency key exists. */
  beginText(input: BeginText, now: number): Promise<TextRow>;
  finishText(idempotencyKey: string, update: { status: string; messageId?: string | null; reason?: string | null }): Promise<void>;
  /** How many texts of this scope the call already has, so the next key gets the next number. */
  countTexts(callId: string, kind: TextKind, linkKind: string | null): Promise<number>;
  /** Texts with a message id, created after `sinceMs`, whose status is not final, oldest first. For polling Sent. */
  pendingTexts(sinceMs: number, limit: number): Promise<PendingText[]>;
  /** One text row by its integer id, or null. */
  getText(id: number): Promise<TextRow | null>;
  /** Applies a delivery status from Sent. Returns false when no text has that message id. */
  recordTextStatus(messageId: string, status: string, price: number | null, reason: string | null): Promise<boolean>;

  /** True the first time an event id is seen, false for a repeat. */
  claimWebhookEvent(id: string, now: number): Promise<boolean>;
  /** Releases an event id after processing failed so the provider can retry it. */
  releaseWebhookEvent(id: string): Promise<void>;
  /** Deletes rate counters and webhook ids older than a day. */
  prune(now: number): Promise<void>;
  close(): Promise<void>;
}
