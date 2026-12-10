import { api, errorMessage } from './api.js';
import { callerLabel } from './calls.js';
import { $, closeOnBackdrop, h, replace, toast } from './dom.js';
import { callOutcome, endReasonLabel, flagLabel, eventDetail, eventLabel, formatClock, formatDateTime, formatDuration, textKindLabel, textStatusLabel, textStatusTone } from './format.js';
import { fact, pill } from './parts.js';

/** Timeline entries that only repeat what the entry before them says. */
const QUIET_EVENTS = new Set(['tool']);

/**
 * @param {{ id: number, kind: string, detail: Record<string, unknown>, at: string }} event
 */
function renderEvent(event) {
  const detail = eventDetail(event);
  return h(
    'li',
    { class: QUIET_EVENTS.has(event.kind) ? 'quiet' : '' },
    h('span', { class: 'name', text: eventLabel(event.kind) }),
    h('time', { datetime: event.at, text: formatClock(event.at) }),
    detail ? h('span', { class: 'detail', text: detail }) : null,
  );
}

/**
 * @param {any} text
 * @param {(id: number) => Promise<void>} onRefresh
 */
function renderText(text, onRefresh) {
  const button = /** @type {HTMLButtonElement} */ (
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      text: 'Refresh status',
      'aria-label': `Refresh the delivery status of the ${textKindLabel(text).toLowerCase()}`,
      onclick: async () => {
        button.disabled = true;
        await onRefresh(text.id);
        button.disabled = false;
      },
    })
  );
  return h(
    'li',
    { class: 'text-card' },
    h(
      'div',
      { class: 'text-card-head' },
      h('strong', { text: textKindLabel(text) }),
      h('span', { class: 'meta' }, pill(textStatusLabel(text.status), textStatusTone(text.status), text.reason ?? undefined)),
    ),
    h(
      'div',
      { class: 'msg-sub' },
      h('span', { text: `To ${text.to}` }),
      h('span', { text: `Template ${text.template}` }),
      text.attempts > 1 ? h('span', { text: `${text.attempts} send attempts` }) : null,
      typeof text.price === 'number' ? h('span', { text: `Price ${text.price}` }) : null,
    ),
    text.reason ? h('p', { class: 'reason', text: text.reason }) : null,
    text.canRefresh ? h('div', {}, button) : null,
  );
}

/**
 * @param {any} call
 * @param {(id: number) => Promise<void>} onRefresh
 */
function renderBody(call, onRefresh) {
  const outcome = callOutcome(call);
  return [
    h(
      'dl',
      { class: 'details' },
      fact('Caller', callerLabel(call), 'mono'),
      fact('Account holder', call.customerName ?? 'Not identified'),
      fact('Started', formatDateTime(call.startedAt)),
      fact('Duration', formatDuration(call.durationSeconds) || 'Still live'),
      fact('End reason', endReasonLabel(call.endReason)),
      fact('Outcome', outcome.label),
    ),
    h('div', { class: 'details-actions' }, pill(outcome.label, outcome.tone), call.flaggedReason ? pill('Flagged', 'warn') : null),
    call.flaggedReason ? h('p', { class: 'flag', text: `Flagged: ${flagLabel(call.flaggedReason)}` }) : null,
    h(
      'section',
      { class: 'dialog-section' },
      h('h3', { text: 'Timeline' }),
      call.events.length ? h('ol', { class: 'events', 'aria-label': 'Timeline' }, call.events.map(renderEvent)) : h('p', { class: 'muted mt-10', text: 'No events were recorded.' }),
      h('p', { class: 'muted mt-10', text: 'No transcript is stored. The timeline has the steps, never the words or the code.' }),
    ),
    h(
      'section',
      { class: 'dialog-section' },
      h('h3', { text: 'Texts sent during the call' }),
      call.texts.length ? h('ul', { class: 'text-list' }, call.texts.map((/** @type {any} */ text) => renderText(text, onRefresh))) : h('p', { class: 'muted mt-10', text: 'No text was sent on this call.' }),
    ),
  ];
}

/**
 * Wires the call dialog.
 * @returns {(call: { id: string }) => Promise<void>} Opens the dialog for a call.
 */
export function initCallDetails() {
  const dialog = /** @type {HTMLDialogElement} */ ($('#call-dialog'));
  const title = $('#call-title');
  const body = $('#call-body');
  closeOnBackdrop(dialog);
  $('#call-close').addEventListener('click', () => dialog.close());

  /** @type {string} */
  let openId = '';

  async function load() {
    try {
      const detail = await api(`/api/admin/calls/${encodeURIComponent(openId)}`);
      title.textContent = `Call from ${callerLabel(detail)}`;
      replace(body, ...renderBody(detail, refreshText));
    } catch (error) {
      replace(body, h('p', { class: 'alert-error', role: 'alert', text: errorMessage(error) }));
    }
  }

  /** @param {number} id */
  async function refreshText(id) {
    try {
      const updated = await api(`/api/admin/texts/${id}/refresh`, { method: 'POST' });
      toast(`Status of the text: ${textStatusLabel(updated.status)}.`);
      await load();
    } catch (error) {
      toast(errorMessage(error));
    }
  }

  return async (call) => {
    openId = call.id;
    title.textContent = 'Call details';
    replace(body, h('p', { class: 'muted', text: 'Loading details.' }));
    if (!dialog.open) dialog.showModal();
    await load();
  };
}
