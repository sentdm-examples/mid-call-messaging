import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dollars, escapeHtml, renderBillPage, renderExpiredPage, SAMPLE_BANNER } from '../src/bill-page';
import type { SampleBill } from '../src/links';

const BILL: SampleBill = {
  holder: 'Elena B.',
  planName: 'Fiber 500',
  accountEnding: '1735',
  statementDate: '2026-12-01',
  dueDate: '2026-12-15',
  lines: [
    { label: 'Fiber 500', amount: '64.99' },
    { label: 'Other charges and credits', amount: '19.21' },
  ],
  amountDue: '84.20',
};

describe('escapeHtml and dollars', () => {
  test('escape the five characters that matter in text and in quoted attributes', () => {
    assert.equal(escapeHtml(`<a href="x" onclick='y'>&</a>`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    assert.equal(escapeHtml('plain text 123'), 'plain text 123');
  });

  test('dollars puts the sign before the amount, also for a credit, and escapes what is not an amount', () => {
    assert.equal(dollars('64.99'), '$64.99');
    assert.equal(dollars('-5.00'), '-$5.00');
    assert.equal(dollars('0.00'), '$0.00');
    assert.equal(dollars('<b>'), '$&lt;b&gt;');
  });
});

describe('renderBillPage', () => {
  test('shows the holder, the plan, the account ending, both dates, every line and the amount due', () => {
    const html = renderBillPage({ bill: BILL, ttlMinutes: 30 });
    for (const text of ['Elena B.', 'Fiber 500', 'Account ending in 1735', '2026-12-01', '2026-12-15', 'Other charges and credits', '$64.99', '$19.21', '$84.20']) assert.ok(html.includes(text), text);
    assert.match(html, /<strong>\$84\.20<\/strong>/);
    assert.ok(html.includes(SAMPLE_BANNER));
    assert.equal(SAMPLE_BANNER, 'Sample bill from the mid-call-messaging repo. Replace LINK_BASE_URL with your own site.');
  });

  test('says how long the link works, in the singular for one minute', () => {
    assert.match(renderBillPage({ bill: BILL, ttlMinutes: 45 }), /works for 45 minutes\./);
    assert.match(renderBillPage({ bill: BILL, ttlMinutes: 1 }), /works for 1 minute\./);
  });

  test('has a disabled sample button and no form, no input, no script, no handler and no link to another site', () => {
    const html = renderBillPage({ bill: BILL, ttlMinutes: 30 });
    assert.match(html, /<button type="button" class="btn btn-primary" disabled>Pay now \(sample, does nothing\)<\/button>/);
    assert.doesNotMatch(html, /<form|<input|<script|\son[a-z]+=|javascript:|href="https?:|src="https?:|type="password"/i);
    assert.doesNotMatch(html, /sign in/i);
  });

  test('is a complete page of the same look: a language, a title, a main landmark, the style sheet, and no search indexing', () => {
    const html = renderBillPage({ bill: BILL, ttlMinutes: 30 });
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<title>Your bill \| Brightline Fiber<\/title>/);
    assert.match(html, /<main class="frame narrow">/);
    assert.match(html, /<link rel="stylesheet" href="\/css\/app\.css">/);
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.match(html, /<th scope="row">Fiber 500<\/th><td>\$64\.99<\/td>/);
  });

  test('escapes every value that comes from data', () => {
    const hostile = '<img src=x onerror=alert(1)>"\'&';
    const html = renderBillPage({
      bill: { holder: hostile, planName: hostile, accountEnding: hostile, statementDate: hostile, dueDate: hostile, lines: [{ label: hostile, amount: hostile }], amountDue: hostile },
      ttlMinutes: 30,
    });
    assert.doesNotMatch(html, /<img/i);
    assert.ok(!html.includes(hostile));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;'));
  });
});

describe('renderExpiredPage', () => {
  test('says only that the link has expired or is not valid, and what to do', () => {
    const html = renderExpiredPage();
    assert.match(html, /This link has expired or is not valid\. Call the help desk again and ask for a new one\./);
    assert.ok(html.includes(SAMPLE_BANNER));
    assert.doesNotMatch(html, /<form|<input|<script|\d{4}|\$/);
    assert.doesNotMatch(html, /signature|tamper|expired at|wrong|unknown customer|inactive/i);
  });
});
