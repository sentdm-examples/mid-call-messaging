/**
 * The sample bill page that the text links to. Pure functions: a bill in, an HTML string out. Every value is escaped,
 * and the page has no script, no form and no address of its own in it. It uses the style sheet of the dashboard.
 */
import type { SampleBill } from './links';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Makes text safe inside HTML, in element content and in quoted attributes. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** `64.99` becomes `$64.99`, and `-5.00` becomes `-$5.00`. */
export function dollars(amount: string): string {
  return amount.startsWith('-') ? `-$${escapeHtml(amount.slice(1))}` : `$${escapeHtml(amount)}`;
}

export const SAMPLE_BANNER = 'Sample bill from the mid-call-messaging repo. Replace LINK_BASE_URL with your own site.';

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | Brightline Fiber</title>
  <meta name="robots" content="noindex">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/css/app.css">
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <span class="logo" aria-hidden="true">BF</span>
        <span>Brightline Fiber</span>
      </div>
    </div>
  </header>

  <main class="frame narrow">
    <section class="band pad sample-banner" aria-label="About this page">
      <p class="note"><strong>${escapeHtml(SAMPLE_BANNER)}</strong></p>
    </section>
${body}
  </main>
</body>
</html>
`;
}

export interface BillPageInput {
  bill: SampleBill;
  /** How long the link works, as the text promised. */
  ttlMinutes: number;
}

/** The bill of one customer. */
export function renderBillPage({ bill, ttlMinutes }: BillPageInput): string {
  const rows = bill.lines
    .map((line) => `          <tr><th scope="row">${escapeHtml(line.label)}</th><td>${dollars(line.amount)}</td></tr>`)
    .join('\n');
  const minutes = `${ttlMinutes} ${ttlMinutes === 1 ? 'minute' : 'minutes'}`;
  return shell(
    'Your bill',
    `
    <section class="band pad" aria-labelledby="title">
      <p class="eyebrow">Your bill</p>
      <h1 id="title" class="mt-14">${escapeHtml(bill.holder)}</h1>
      <dl class="details mt-14">
        <div><dt>Plan</dt><dd>${escapeHtml(bill.planName)}</dd></div>
        <div><dt>Account</dt><dd>Account ending in ${escapeHtml(bill.accountEnding)}</dd></div>
        <div><dt>Statement date</dt><dd>${escapeHtml(bill.statementDate)}</dd></div>
        <div><dt>Due date</dt><dd>${escapeHtml(bill.dueDate)}</dd></div>
      </dl>
    </section>

    <section class="band pad" aria-labelledby="charges-title">
      <h2 id="charges-title">Charges</h2>
      <table class="bill-table mt-14">
        <caption class="visually-hidden">Charges on this statement</caption>
        <tbody>
${rows}
        </tbody>
      </table>
      <div class="amount-due mt-14">
        <span class="eyebrow">Amount due</span>
        <strong>${dollars(bill.amountDue)}</strong>
        <span class="muted">Due ${escapeHtml(bill.dueDate)}</span>
      </div>
      <div class="details-actions mt-14">
        <button type="button" class="btn btn-primary" disabled>Pay now (sample, does nothing)</button>
      </div>
      <p class="muted mt-14">This link was texted to the number on file and works for ${minutes}.</p>
    </section>`,
  );
}

/** The page for a link that is expired, altered or unknown. It says the same for each, so that it tells a visitor nothing about why. */
export function renderExpiredPage(): string {
  return shell(
    'Link not valid',
    `
    <section class="band pad" aria-labelledby="title">
      <p class="eyebrow">Your bill</p>
      <h1 id="title" class="mt-14">Link not valid</h1>
      <p class="lede mt-14">This link has expired or is not valid. Call the help desk again and ask for a new one.</p>
    </section>`,
  );
}
