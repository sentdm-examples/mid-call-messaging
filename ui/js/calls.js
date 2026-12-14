import { h, replace } from './dom.js';
import { callOutcome, flagLabel, formatDateTime, formatDuration } from './format.js';
import { emptyState, pill } from './parts.js';

/**
 * @typedef {{ id: string, caller: string | null, customerName: string | null, startedAt: string, endedAt: string | null, durationSeconds: number | null, live: boolean, state: string, verified: boolean, transferred: boolean, flaggedReason: string | null, endReason: string | null }} Call
 */

export const CALL_FILTERS = [
  { id: 'all', label: 'All', match: () => true },
  { id: 'verified', label: 'Verified', match: (/** @type {Call} */ call) => call.verified },
  { id: 'transferred', label: 'Transferred', match: (/** @type {Call} */ call) => call.transferred },
  { id: 'flagged', label: 'Flagged', match: (/** @type {Call} */ call) => call.flaggedReason !== null },
];

const EMPTY = {
  all: ['No calls yet', 'Calls appear here after someone phones the number of the voice agent.'],
  verified: ['No verified calls', 'A call is verified when the caller reads the texted code back correctly.'],
  transferred: ['No transferred calls', 'Calls that the agent put through to the support line appear here.'],
  flagged: ['No flagged calls', 'A call is flagged after three wrong codes.'],
};

/** @param {Call} call */
export const callerLabel = (call) => call.caller ?? 'No caller number';

/**
 * @param {Call} call
 * @param {number} index
 * @param {boolean} animate
 * @param {(call: Call) => void} onDetails
 */
function renderRow(call, index, animate, onDetails) {
  const outcome = callOutcome(call);
  const duration = formatDuration(call.durationSeconds);
  return h(
    'li',
    { class: `row ${animate ? 'appear' : ''}`.trim(), '--n': index },
    h(
      'div',
      { class: 'who' },
      h('div', {}, h('strong', { class: 'mono', text: callerLabel(call) }), call.customerName ? h('span', { class: 'muted', text: ` ${call.customerName}` }) : null),
      h(
        'div',
        { class: 'meta' },
        pill(outcome.label, outcome.tone),
        call.flaggedReason ? pill('Flagged', 'warn', flagLabel(call.flaggedReason)) : null,
        duration ? h('span', { text: duration }) : null,
        h('span', { text: formatDateTime(call.startedAt) }),
      ),
    ),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': `Details for the call from ${callerLabel(call)} at ${formatDateTime(call.startedAt)}`, onclick: () => onDetails(call), text: 'Details' })),
  );
}

/**
 * @param {HTMLElement} container
 * @param {Call[]} calls
 * @param {string} filter
 * @param {boolean} animate
 * @param {(call: Call) => void} onDetails
 */
export function renderCalls(container, calls, filter, animate, onDetails) {
  const active = CALL_FILTERS.find((entry) => entry.id === filter) ?? CALL_FILTERS[0];
  const shown = calls.filter(active.match);
  if (shown.length === 0) {
    const [title, text] = EMPTY[/** @type {keyof typeof EMPTY} */ (active.id)];
    replace(container, emptyState(title, text));
    return;
  }
  replace(container, h('ul', { class: 'list' }, shown.map((call, index) => renderRow(call, index, animate, onDetails))));
}
