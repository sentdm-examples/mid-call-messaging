const TEXT_STATUS = {
  pending: 'Pending',
  accepted: 'Accepted',
  queued: 'Queued',
  sent: 'Sent',
  routed: 'Routed',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Failed',
  undelivered: 'Undelivered',
  rejected: 'Rejected',
  blocked: 'Blocked',
  filtered: 'Filtered',
  cancelled: 'Cancelled',
};

const LINK_KINDS = { bill: 'Bill link', outage_status: 'Outage status link' };
const TEXT_PROBLEMS = new Set(['failed', 'undelivered', 'rejected', 'blocked', 'filtered']);

/**
 * @param {Record<string, string>} labels
 * @param {string | null | undefined} key
 * @returns {string}
 */
function lookup(labels, key) {
  if (!key) return '';
  return labels[key] ?? key.replaceAll('_', ' ');
}

/** @param {string} status */
export const textStatusLabel = (status) => lookup(TEXT_STATUS, status);

/**
 * @param {string} status
 * @returns {'good' | 'bad' | 'info' | ''}
 */
export function textStatusTone(status) {
  if (status === 'delivered' || status === 'read') return 'good';
  if (TEXT_PROBLEMS.has(status)) return 'bad';
  if (status === 'cancelled') return '';
  return 'info';
}

/**
 * @param {{ kind: string, linkKind: string | null }} text
 * @returns {string}
 */
export function textKindLabel(text) {
  return text.kind === 'code' ? 'Verification code' : lookup(LINK_KINDS, text.linkKind) || 'Link';
}

/** What a call that is still on is doing, by state. */
const LIVE_STEPS = {
  greeting: 'greeting',
  awaiting_account: 'asking for the account number',
  awaiting_mobile: 'asking for the mobile number',
  confirming_account: 'confirming the account number',
  confirming_mobile: 'confirming the mobile number',
  identified: 'identified',
  awaiting_code: 'waiting for the code',
  verified: 'verified',
  locked: 'locked',
};

/** The states of a call that ended before the caller was identified. */
const BEFORE_IDENTITY = new Set(['greeting', 'awaiting_account', 'awaiting_mobile', 'confirming_account', 'confirming_mobile']);

/**
 * The state of a call as one short label and tone.
 * @param {{ live: boolean, state: string, transferred: boolean, flaggedReason: string | null }} call
 * @returns {{ label: string, tone: 'good' | 'warn' | 'info' | 'bad' | '' }}
 */
export function callOutcome(call) {
  if (call.live) return { label: `Live, ${lookup(LIVE_STEPS, call.state)}`, tone: 'info' };
  if (call.state === 'locked') return { label: 'Locked, transferred', tone: 'bad' };
  if (call.transferred) return { label: 'Transferred', tone: 'warn' };
  if (call.state === 'verified') return { label: 'Verified', tone: 'good' };
  if (BEFORE_IDENTITY.has(call.state)) return { label: 'Not identified', tone: '' };
  return { label: 'Ended', tone: '' };
}

const END_REASONS = { credential_requests: 'Too many requests for an account number or password' };

/**
 * @param {string | null} reason
 * @returns {string}
 */
export function endReasonLabel(reason) {
  if (!reason) return 'Not ended';
  if (Object.hasOwn(END_REASONS, reason)) return END_REASONS[/** @type {keyof typeof END_REASONS} */ (reason)];
  const text = reason.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * @param {string} status
 * @returns {'good' | 'warn' | 'bad' | ''}
 */
export function checkTone(status) {
  if (status === 'ok') return 'good';
  if (status === 'warn') return 'warn';
  if (status === 'fail') return 'bad';
  return '';
}

const EVENT_LABELS = {
  call_started: 'Call started',
  identified: 'Account identified',
  identity_step: 'Identity step',
  code_step: 'Code step',
  identity_checked: 'Identity checked',
  identity_blocked: 'Identity check blocked',
  code_sent: 'Code texted',
  code_checked: 'Code checked',
  locked: 'Call locked',
  link_sent: 'Link texted',
  link_refused: 'Link refused',
  limit_reached: 'Limit reached',
  tool: 'Tool used',
  llm_error: 'Language model error',
  transfer_requested: 'Transfer requested',
  transferred: 'Transferred to support',
  transfer_failed: 'Transfer failed',
  transfer_refused: 'Transfer refused',
  credential_request_refused: 'Asked for an account number or password, declined',
  ended: 'Call ended',
};

const IDENTIFIED_BY = { account_and_mobile: 'by account number and mobile number' };
/** The steps of reading a number back to the caller. The number itself is never part of an event. */
const CONFIRM_STEPS = {
  account_confirming: 'Read back the account number',
  account_confirmed: 'Account number confirmed by the caller',
  account_rejected: 'Caller said the account number was wrong',
  mobile_confirming: 'Read back the mobile number',
  mobile_confirmed: 'Mobile number confirmed by the caller',
  mobile_rejected: 'Caller said the mobile number was wrong',
};

/** The words for a count of digits heard so far. Only counts are ever shown, never digits. */
const PARTIAL_WHAT = { account_partial: 'the account number', mobile_partial: 'the mobile number', code_partial: 'the code' };

/**
 * One timeline entry for a step of reading digits: what was heard so far, or that hearing failed.
 * @param {string} kind
 * @param {Record<string, unknown>} d
 * @returns {string}
 */
function stepDetail(kind, d) {
  const step = typeof d.step === 'string' ? d.step : '';
  // account_received is no longer written, and stays here for the rows of earlier calls.
  if (step === 'account_received') return 'Account number received';
  if (Object.hasOwn(CONFIRM_STEPS, step)) return CONFIRM_STEPS[/** @type {keyof typeof CONFIRM_STEPS} */ (step)];
  if (step === 'hearing_trouble') return kind === 'code_step' ? 'Trouble hearing the code' : 'Trouble hearing the number';
  if (step === 'capture_failed') return 'Too many tries reading the number, transferred to support';
  const what = lookup(PARTIAL_WHAT, step);
  if (Object.hasOwn(PARTIAL_WHAT, step)) {
    return typeof d.have === 'number' && typeof d.need === 'number' ? `Heard ${d.have} of ${d.need} digits of ${what}` : `Heard part of ${what}`;
  }
  return what;
}

const FLAG_REASONS = {
  capture_failed: 'Too many tries reading the number, transferred to support',
  credential_requests: 'Too many requests for an account number or password',
};

/**
 * The words for the reason a call was flagged. A reason that has no entry is shown as it was recorded.
 * @param {string} reason
 * @returns {string}
 */
export const flagLabel = (reason) => lookup(FLAG_REASONS, reason);
const TRANSFER_REFUSED = { caller_requested: 'The caller had not asked for a person', cannot_help: 'Too early to give up' };
const CODE_RESULTS = { verified: 'correct', wrong: 'wrong', expired: 'expired', none: 'no active code', locked: 'too many wrong codes' };

/** @param {string} kind */
export const eventLabel = (kind) => lookup(EVENT_LABELS, kind);

/**
 * A plain sentence for the detail of one timeline entry.
 * @param {{ kind: string, detail: Record<string, unknown> }} event
 * @returns {string}
 */
export function eventDetail(event) {
  const d = event.detail;
  const text = (/** @type {unknown} */ value) => (typeof value === 'string' ? value : '');
  switch (event.kind) {
    case 'call_started':
      return d.callerId === 'present' ? 'Caller ID shown' : 'No caller ID';
    case 'identified':
      return lookup(IDENTIFIED_BY, text(d.by));
    case 'identity_step':
    case 'code_step':
      return stepDetail(event.kind, d);
    case 'identity_checked':
      return d.result === 'match' ? 'The account number and the mobile number match' : `The details do not match, attempt ${d.attempt}`;
    case 'identity_blocked':
      return lookup({}, text(d.reason));
    case 'credential_request_refused':
      return typeof d.count === 'number' ? `Request number ${d.count}` : '';
    case 'transfer_refused':
      return lookup(TRANSFER_REFUSED, text(d.reason));
    case 'code_sent':
      return `To ${text(d.to)}, ${text(d.outcome)}${d.cause ? `, ${text(d.cause)}` : ''}`;
    case 'code_checked': {
      const left = typeof d.attemptsLeft === 'number' ? `, ${d.attemptsLeft} left` : '';
      return `The code was ${lookup(CODE_RESULTS, text(d.result))}${left}`;
    }
    case 'link_sent':
      return `${lookup(LINK_KINDS, text(d.linkKind))} to ${text(d.to)}, ${text(d.outcome)}${d.cause ? `, ${text(d.cause)}` : ''}`;
    case 'link_refused':
      return `${lookup(LINK_KINDS, text(d.linkKind))} needs a verified code`;
    case 'limit_reached':
      return lookup({}, text(d.which));
    case 'tool':
      return `${text(d.name).replaceAll('_', ' ')}${d.ok === false ? ', refused' : ''}`;
    case 'llm_error':
      return lookup({}, text(d.kind));
    case 'transfer_requested':
    case 'transferred':
    case 'transfer_failed':
    case 'ended':
      return lookup({}, text(d.reason));
    default:
      return Object.entries(d)
        .map(([key, value]) => `${key}: ${String(value)}`)
        .join(', ');
  }
}

/**
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/**
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatDateTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replaceAll('\u202f', ' ');
}

/**
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatClock(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).replaceAll('\u202f', ' ');
}
