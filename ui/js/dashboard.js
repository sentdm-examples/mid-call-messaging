import { api, errorMessage } from './api.js';
import { initCallDetails } from './call-details.js';
import { CALL_FILTERS, renderCalls } from './calls.js';
import { $, h, toast } from './dom.js';
import { loadReadiness } from './readiness.js';
import { initTabs } from './tabs.js';
import { initWebCall, loadWebCall } from './webcall.js';

const REFRESH_MS = 4000;

/**
 * @typedef {{ callsToday: number, activeCalls: number, verified: number, transferred: number, flagged: number, linksSent: number, textsDelivered: number, textsFailed: number }} Summary
 */

/** @type {import('./calls.js').Call[]} */
let calls = [];
let filter = 'all';
let signature = '';
let animate = true;
let currentTab = 'overview';
let readinessLoaded = false;
let webCallLoaded = false;

const callList = $('#calls');
/** @type {(call: { id: string }) => Promise<void>} */
let openCall = async () => {};

/**
 * @param {string} id
 * @param {number} value
 * @param {boolean} hot
 */
function setStat(id, value, hot) {
  $(`#stat-${id}`).textContent = String(value);
  const card = document.getElementById(`stat-${id}-card`);
  if (card) card.classList.toggle('hot', hot);
}

/** @param {Summary} summary */
function renderSummary(summary) {
  setStat('calls', summary.callsToday, false);
  setStat('verified', summary.verified, false);
  setStat('transferred', summary.transferred, false);
  setStat('delivered', summary.textsDelivered, false);
  setStat('active', summary.activeCalls, false);
  setStat('flagged', summary.flagged, summary.flagged > 0);
  setStat('links', summary.linksSent, false);
  setStat('failed', summary.textsFailed, summary.textsFailed > 0);
}

function renderCallList() {
  renderCalls(callList, calls, filter, animate, openCall);
  animate = false;
}

function drawFilters() {
  const node = $('#call-filters');
  const hadFocus = node.contains(document.activeElement);
  node.textContent = '';
  for (const entry of CALL_FILTERS) {
    const on = entry.id === filter;
    node.append(
      h('button', {
        type: 'button',
        'aria-pressed': String(on),
        class: on ? 'on' : '',
        text: entry.label,
        onclick: () => {
          filter = entry.id;
          animate = true;
          drawFilters();
          renderCallList();
        },
      }),
    );
  }
  if (hadFocus) /** @type {HTMLElement} */ (node.querySelector('.on')).focus();
}

async function refresh() {
  try {
    const [summary, nextCalls] = await Promise.all([api('/api/admin/summary'), api('/api/admin/calls')]);
    const next = JSON.stringify([summary, nextCalls]);
    if (next === signature) return;
    const callsChanged = signature === '' || JSON.stringify(nextCalls) !== JSON.stringify(calls);
    signature = next;
    calls = nextCalls;
    renderSummary(summary);
    if (callsChanged) renderCallList();
  } catch (error) {
    if (signature === '') callList.replaceChildren(h('p', { class: 'alert-error', role: 'alert', text: errorMessage(error) }));
  }
}

function shouldPoll() {
  return document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && (currentTab === 'overview' || currentTab === 'calls');
}

/** @param {string} id */
function onTab(id) {
  currentTab = id;
  if (id === 'readiness' && !readinessLoaded) {
    readinessLoaded = true;
    loadReadiness(false);
  }
  if (id === 'webcall' && !webCallLoaded) {
    webCallLoaded = true;
    loadWebCall();
  }
  if (id === 'overview' || id === 'calls') refresh();
}

async function start() {
  const session = await api('/api/session').catch(() => ({ required: false, signedIn: true }));
  if (session.required && !session.signedIn) {
    window.location.replace('/login');
    return;
  }
  const config = await api('/api/config');
  $('#business').textContent = config.businessName;
  document.title = `${config.businessName} help desk`;
  const environment = $('#mode');
  environment.textContent = config.sandbox ? 'Sandbox' : 'Live';
  environment.className = `mode ${config.sandbox ? 'sandbox' : 'live'}`;
  environment.title = config.sandbox ? 'Sandbox mode. Nothing is delivered to a phone.' : 'Live mode. Texts are delivered to real phones.';

  if (session.required) {
    const signOut = $('#signout');
    signOut.hidden = false;
    signOut.addEventListener('click', async () => {
      try {
        await api('/api/logout', { method: 'POST' });
        window.location.assign('/login');
      } catch (error) {
        toast(errorMessage(error));
      }
    });
  }

  openCall = initCallDetails();
  initWebCall();
  const recheck = /** @type {HTMLButtonElement} */ ($('#recheck'));
  recheck.addEventListener('click', async () => {
    recheck.disabled = true;
    await loadReadiness(true);
    recheck.disabled = false;
    toast('Readiness checked again.');
  });

  drawFilters();
  initTabs($('.tabnav'), onTab);
  await refresh();

  window.setInterval(() => {
    if (shouldPoll()) refresh();
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (shouldPoll()) refresh();
  });
}

start().catch((error) => {
  callList.replaceChildren(h('p', { class: 'alert-error', role: 'alert', text: errorMessage(error) }));
});
