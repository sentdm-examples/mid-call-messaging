import { api, errorMessage } from './api.js';
import { $, h, replace } from './dom.js';
import { checkTone } from './format.js';
import { pill } from './parts.js';

const OVERALL = {
  ok: ['Everything is ready.', 'good', 'OK'],
  warn: ['The agent works, with warnings.', 'warn', 'Warning'],
  fail: ['The agent cannot take calls yet.', 'bad', 'Failed'],
};

const CHECK_LABELS = { ok: 'OK', warn: 'Warning', fail: 'Failed', skipped: 'Skipped' };

/**
 * @typedef {{ id: string, label: string, status: string, detail: string, fix: string | null }} Check
 * @typedef {{ status: string, checks: Check[], checkedAt: string }} Readiness
 */

/**
 * @param {HTMLElement} container
 * @param {Readiness} data
 */
function renderReady(container, data) {
  const [summary, tone, word] = OVERALL[/** @type {keyof typeof OVERALL} */ (data.status)] ?? [data.status, '', data.status];
  replace(
    container,
    h('div', { class: 'ready-head' }, h('p', {}, pill(word, tone), summary)),
    h(
      'ul',
      { class: 'ready-list' },
      data.checks.map((check) =>
        h(
          'li',
          {},
          pill(CHECK_LABELS[/** @type {keyof typeof CHECK_LABELS} */ (check.status)] ?? check.status, checkTone(check.status)),
          h('div', {}, h('strong', { text: check.label }), h('p', { class: 'muted', text: check.detail })),
          check.fix ? h('p', { class: 'fix', text: `Fix: ${check.fix}` }) : null,
        ),
      ),
    ),
  );
}

/**
 * Loads the readiness checklist into its card.
 * @param {boolean} refresh
 */
export async function loadReadiness(refresh) {
  const container = $('#readiness-body');
  try {
    /** @type {Readiness} */
    const data = await api(`/api/admin/readiness${refresh ? '?refresh=1' : ''}`);
    renderReady(container, data);
  } catch (error) {
    replace(container, h('p', { class: 'alert-error', role: 'alert', text: `Readiness could not be loaded. ${errorMessage(error)}` }));
  }
}
