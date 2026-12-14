import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CONTENT_SECURITY_POLICY, resolveStatic, UI_DIR } from '../src/server';

const APP_PAGES = ['index.html', 'login.html'] as const;
/** The sample page behind the outage link in the text. It has a style sheet and no script. The bill page is made by the router, from the token in its link. */
const HELP_PAGES = ['help/outage.html'] as const;
const PAGES = [...APP_PAGES, ...HELP_PAGES] as const;
const hasScript = (page: string) => (APP_PAGES as readonly string[]).includes(page);
const read = (path: string) => readFileSync(join(UI_DIR, path), 'utf8');

function files(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, keep) : keep(name) ? [path] : [];
  });
}

/** The values of an attribute in the markup, such as every src. */
const attributes = (html: string, name: string) => [...html.matchAll(new RegExp(`\\b${name}="([^"]*)"`, 'g'))].map((match) => match[1] as string);

describe('the html pages', () => {
  for (const page of PAGES) {
    const html = read(page);

    test(`${page}: every script and style sheet it names is a file the server serves`, () => {
      const references = [...attributes(html, 'src'), ...attributes(html, 'href')].filter((value) => value.startsWith('/'));
      assert.ok(references.length >= (hasScript(page) ? 2 : 1), 'the page loads its style sheet and, for the app pages, a script');
      for (const reference of references) {
        const file = resolveStatic(UI_DIR, reference);
        assert.ok(file && existsSync(file), `${page} references ${reference}, which is not served`);
      }
    });

    test(`${page}: has one module script, no inline script and no inline style`, () => {
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      assert.equal(scripts.length, hasScript(page) ? 1 : 0);
      if (hasScript(page)) {
        assert.match(scripts[0]?.[1] ?? '', /type="module"/);
        assert.match(scripts[0]?.[1] ?? '', /src="\/js\/[a-z-]+\.js"/);
        assert.equal((scripts[0]?.[2] ?? '').trim(), '', 'the script tag has no body');
      }
      assert.doesNotMatch(html, /<style\b/i);
      assert.doesNotMatch(html, /\sstyle\s*=/i);
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handler');
      assert.doesNotMatch(html, /javascript:/i);
    });

    test(`${page}: loads nothing from another site`, () => {
      assert.doesNotMatch(html, /(?:src|href|action)\s*=\s*"(?:https?:)?\/\//i);
      assert.doesNotMatch(html, /https?:\/\/(?!www\.w3\.org)/i, 'no web address at all, so no CDN');
    });

    test(`${page}: has a language, a title, labelled controls and a main landmark`, () => {
      assert.match(html, /<html lang="en">/);
      assert.match(html, /<title>[^<]+<\/title>/);
      assert.match(html, /<main\b/);
      for (const id of [...html.matchAll(/<input\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1] as string)) {
        assert.match(html, new RegExp(`<label\\b[^>]*for="${id}"`), `the input ${id} has a label`);
      }
      for (const button of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
        assert.ok(/aria-label=/.test(button[1] ?? '') || (button[2] ?? '').trim() !== '', `a button without a name: ${button[0]}`);
      }
    });
  }

  test('the sample outage page carries the banner that says it is a sample, and shows no address or number of a customer', () => {
    for (const page of HELP_PAGES) {
      const html = read(page);
      assert.match(html, /Sample page from the mid-call-messaging repo\. Replace LINK_BASE_URL with your own site\./, page);
      assert.doesNotMatch(html, /\b\d{8}\b|\+1\d{10}|acct/, page);
    }
    assert.match(read('help/outage.html'), /No known outage/);
  });

  test('there is no static bill page and no sign in placeholder: the bill is made from the token in the link', () => {
    assert.equal(existsSync(join(UI_DIR, 'help', 'bill.html')), false);
    for (const file of files(UI_DIR, (name) => name.endsWith('.html'))) assert.doesNotMatch(readFileSync(file, 'utf8'), /disabled-fieldset|Sign in to your Brightline Fiber account/, file);
  });

  test('the dashboard has an aria-live status region, a tab list with a panel for each tab, and dialogs with a label', () => {
    const html = read('index.html');
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /role="tablist"/);
    const tabs = [...html.matchAll(/role="tab" id="tab-([a-z]+)" aria-controls="(panel-[a-z]+)"/g)];
    assert.deepEqual(tabs.map((tab) => tab[1]), ['overview', 'calls', 'readiness', 'webcall']);
    for (const tab of tabs) assert.match(html, new RegExp(`id="${tab[2]}" role="tabpanel" aria-labelledby="tab-${tab[1]}"`));
    for (const dialog of html.matchAll(/<dialog\b[^>]*>/g)) assert.match(dialog[0], /aria-labelledby=/);
  });

  test('every element id that a script looks up exists on the page that loads it', () => {
    const ids = (html: string) => new Set(attributes(html, 'id'));
    const found = (source: string) => [...source.matchAll(/\$\('#([a-z][a-z0-9-]*)'\)|getElementById\('([a-z][a-z0-9-]*)'\)/g)].map((match) => (match[1] ?? match[2]) as string);
    const stats = [...read('js/dashboard.js').matchAll(/setStat\('([a-z]+)'/g)].map((match) => `stat-${match[1]}`);
    const dashboard = files(join(UI_DIR, 'js'), (name) => name.endsWith('.js') && name !== 'login.js').map((file) => readFileSync(file, 'utf8'));
    const missing = [...dashboard.flatMap(found), ...stats].filter((id) => !ids(read('index.html')).has(id));
    assert.deepEqual(missing, [], 'dashboard scripts look up ids that index.html lacks');
    const login = found(read('js/login.js')).filter((id) => !ids(read('login.html')).has(id));
    assert.deepEqual(login, []);
  });
});

describe('the scripts', () => {
  const scripts = files(join(UI_DIR, 'js'), (name) => name.endsWith('.js'));

  test('there are scripts to check', () => {
    assert.ok(scripts.length >= 8);
  });

  test('every relative import resolves to a file', () => {
    for (const file of scripts) {
      for (const match of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) {
        assert.ok(existsSync(resolve(dirname(file), match[1] as string)), `${file} imports ${match[1]}`);
      }
    }
  });

  test('no script loads code from a web address, builds markup from text or evaluates text', () => {
    for (const file of scripts) {
      const source = readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /from\s*'https?:/, file);
      assert.doesNotMatch(source, /\bimport\(\s*'https?:/, file);
      assert.doesNotMatch(source, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, file);
    }
  });

  test('the voice client is loaded from the vendored copy that the server serves', () => {
    const source = readFileSync(join(UI_DIR, 'js', 'webcall.js'), 'utf8');
    const url = /SDK_URL = '([^']+)'/.exec(source)?.[1] ?? '';
    const file = resolveStatic(UI_DIR, url);
    assert.ok(file && existsSync(file), `${url} is served`);
  });
});

describe('the vendored voice client', () => {
  const dir = join(UI_DIR, 'vendor', 'sent-voice-client');

  test('ships its license, its notices and the service worker', () => {
    for (const name of ['LICENSE', 'THIRD_PARTY_LICENSES.txt', 'README.txt', 'sw.js', 'sent-voice-client.js', 'sinch-rtc.js', 'index.js']) {
      assert.ok(existsSync(join(dir, name)), name);
    }
    assert.match(readFileSync(join(dir, 'LICENSE'), 'utf8'), /Apache License/);
  });

  test('is the version the package depends on', () => {
    const lock = JSON.parse(readFileSync(join(UI_DIR, '..', 'node_modules', '@sentdm', 'voice-client', 'package.json'), 'utf8')) as { version: string };
    assert.match(readFileSync(join(dir, 'README.txt'), 'utf8'), new RegExp(`@sentdm/voice-client ${lock.version.replaceAll('.', '\\.')}`));
  });

  test('is the service worker of the installed package, unchanged', () => {
    const installed = readFileSync(join(UI_DIR, '..', 'node_modules', '@sentdm', 'voice-client', 'sw.js'), 'utf8');
    assert.equal(readFileSync(join(dir, 'sw.js'), 'utf8'), installed);
  });

  test('the fonts have their license next to them', () => {
    assert.ok(existsSync(join(UI_DIR, 'fonts', 'Inter-LICENSE.txt')));
    const css = read('css/app.css');
    for (const url of css.matchAll(/url\("([^"]+)"\)/g)) {
      if ((url[1] ?? '').startsWith('data:')) continue;
      assert.ok(existsSync(resolve(UI_DIR, 'css', url[1] as string)), `the style sheet names ${url[1]}`);
    }
  });
});

describe('the content security policy', () => {
  const directives = new Map(CONTENT_SECURITY_POLICY.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name as string, values]));

  test('lets only the app itself run script and apply style, with no inline allowance', () => {
    assert.deepEqual(directives.get('script-src'), ["'self'"]);
    assert.deepEqual(directives.get('style-src'), ["'self'"]);
    assert.doesNotMatch(CONTENT_SECURITY_POLICY, /unsafe-inline|unsafe-eval|\*\s|https?:\/\/\*(?!\.)/);
  });

  test('blocks framing, plugins and a changed base address', () => {
    assert.deepEqual(directives.get('frame-ancestors'), ["'none'"]);
    assert.deepEqual(directives.get('object-src'), ["'none'"]);
    assert.deepEqual(directives.get('base-uri'), ["'none'"]);
    assert.deepEqual(directives.get('default-src'), ["'self'"]);
  });

  test('allows the browser call to reach Sent and the calling engine, and nothing else outside the app', () => {
    const connect = directives.get('connect-src') ?? [];
    assert.deepEqual(connect, ["'self'", 'wss:', 'https://api.sent.dm', 'https://*.api.sinch.com', 'https://rtc.sinch.com']);
    for (const name of ['script-src', 'style-src', 'font-src', 'img-src']) {
      assert.ok((directives.get(name) ?? []).every((value) => value.startsWith("'") || value === 'data:'), `${name} names no other site`);
    }
  });

  test('every source that the style sheet and the pages use is allowed by the policy', () => {
    const css = read('css/app.css');
    assert.match(css, /url\("data:image\/svg\+xml/, 'the halftone image is a data address');
    assert.ok((directives.get('img-src') ?? []).includes('data:'));
    assert.ok((directives.get('font-src') ?? []).includes("'self'"));
    assert.ok((directives.get('worker-src') ?? []).includes("'self'"), 'the service worker of the voice client');
  });
});

interface Labels {
  eventLabel(kind: string): string;
  eventDetail(event: { kind: string; detail: Record<string, unknown> }): string;
  flagLabel(reason: string): string;
  endReasonLabel(reason: string | null): string;
  callOutcome(call: { live: boolean; state: string; transferred: boolean; flaggedReason: string | null }): { label: string; tone: string };
}

describe('the timeline labels of the dashboard', () => {
  // The dashboard script is a browser module with no declarations, and its path is a file in this repo. It is loaded the way the browser loads it.
  const load = async (): Promise<Labels> => (await import(pathToFileURL(join(UI_DIR, 'js', 'format.js')).href)) as Labels;
  const entry = (kind: string, detail: Record<string, unknown>) => ({ kind, detail });

  test('steps of reading digits are shown as counts in plain words', async () => {
    const { eventDetail, eventLabel } = await load();
    assert.equal(eventDetail(entry('identity_step', { step: 'mobile_partial', have: 7, need: 10 })), 'Heard 7 of 10 digits of the mobile number');
    assert.equal(eventDetail(entry('identity_step', { step: 'account_partial', have: 4, need: 8 })), 'Heard 4 of 8 digits of the account number');
    assert.equal(eventDetail(entry('code_step', { step: 'code_partial', have: 3, need: 6 })), 'Heard 3 of 6 digits of the code');
    assert.equal(eventDetail(entry('identity_step', { step: 'hearing_trouble', have: 2, need: 8 })), 'Trouble hearing the number');
    assert.equal(eventDetail(entry('code_step', { step: 'hearing_trouble', have: 2, need: 6 })), 'Trouble hearing the code');
    assert.equal(eventDetail(entry('identity_step', { step: 'capture_failed', rounds: 3 })), 'Too many tries reading the number, transferred to support');
    assert.equal(eventDetail(entry('identity_step', { step: 'account_received' })), 'Account number received');
    assert.equal(eventLabel('identity_step'), 'Identity step');
    assert.equal(eventLabel('code_step'), 'Code step');
  });

  test('a step with no counts still reads well, and no label can carry a digit that the caller said', async () => {
    const { eventDetail } = await load();
    assert.equal(eventDetail(entry('identity_step', { step: 'mobile_partial' })), 'Heard part of the mobile number');
    for (const step of ['account_partial', 'mobile_partial', 'code_partial', 'hearing_trouble', 'capture_failed']) {
      const text = eventDetail(entry(step === 'code_partial' ? 'code_step' : 'identity_step', { step, have: 5, need: 8, rounds: 2 }));
      assert.doesNotMatch(text, /\d{3,}/, `${step} shows counts of one or two digits at most`);
    }
  });

  test('the flag reason capture_failed is shown in words, and other reasons are shown as recorded', async () => {
    const { flagLabel } = await load();
    assert.equal(flagLabel('capture_failed'), 'Too many tries reading the number, transferred to support');
    assert.equal(flagLabel('too many wrong verification codes'), 'too many wrong verification codes');
  });

  test('the removed and the new events have labels, and a call that waits for digits shows its step', async () => {
    const { eventLabel, callOutcome } = await load();
    for (const kind of ['identity_step', 'identity_checked', 'identity_blocked', 'transfer_refused', 'code_step']) assert.doesNotMatch(eventLabel(kind), /_/, kind);
    assert.equal(callOutcome({ live: true, state: 'awaiting_mobile', transferred: false, flaggedReason: null }).label, 'Live, asking for the mobile number');
    assert.equal(callOutcome({ live: false, state: 'awaiting_account', transferred: false, flaggedReason: null }).label, 'Not identified');
  });

  test('reading a number back to the caller, and refusing to ask for credentials, are shown in plain words with counts only', async () => {
    const { eventDetail, eventLabel, flagLabel, endReasonLabel, callOutcome } = await load();
    const steps: [string, string][] = [
      ['account_confirming', 'Read back the account number'],
      ['account_confirmed', 'Account number confirmed by the caller'],
      ['account_rejected', 'Caller said the account number was wrong'],
      ['mobile_confirming', 'Read back the mobile number'],
      ['mobile_confirmed', 'Mobile number confirmed by the caller'],
      ['mobile_rejected', 'Caller said the mobile number was wrong'],
    ];
    for (const [step, words] of steps) assert.equal(eventDetail(entry('identity_step', { step })), words, step);
    assert.equal(eventDetail(entry('identity_step', { step: 'account_received' })), 'Account number received', 'rows of earlier calls still read well');

    assert.equal(eventLabel('credential_request_refused'), 'Asked for an account number or password, declined');
    assert.equal(eventDetail(entry('credential_request_refused', { count: 2 })), 'Request number 2');
    assert.equal(eventDetail(entry('credential_request_refused', {})), '');
    assert.equal(flagLabel('credential_requests'), 'Too many requests for an account number or password');
    assert.equal(endReasonLabel('credential_requests'), 'Too many requests for an account number or password');
    assert.equal(endReasonLabel('caller_hung_up'), 'Caller hung up');
    assert.equal(endReasonLabel(null), 'Not ended');

    assert.equal(callOutcome({ live: true, state: 'confirming_account', transferred: false, flaggedReason: null }).label, 'Live, confirming the account number');
    assert.equal(callOutcome({ live: true, state: 'confirming_mobile', transferred: false, flaggedReason: null }).label, 'Live, confirming the mobile number');
    for (const state of ['confirming_account', 'confirming_mobile']) assert.equal(callOutcome({ live: false, state, transferred: false, flaggedReason: null }).label, 'Not identified', state);
  });

  test('no label or step text of the dashboard holds a digit', async () => {
    const { eventDetail, eventLabel, flagLabel, endReasonLabel, callOutcome } = await load();
    const kinds = ['identity_step', 'code_step', 'identity_checked', 'identity_blocked', 'credential_request_refused', 'transfer_refused'];
    const steps = ['account_confirming', 'account_confirmed', 'account_rejected', 'mobile_confirming', 'mobile_confirmed', 'mobile_rejected', 'hearing_trouble', 'capture_failed', 'account_received'];
    const texts = [
      ...kinds.map(eventLabel),
      ...kinds.flatMap((kind) => steps.map((step) => eventDetail(entry(kind, { step })))),
      flagLabel('capture_failed'),
      flagLabel('credential_requests'),
      endReasonLabel('credential_requests'),
      ...['confirming_account', 'confirming_mobile', 'awaiting_account', 'awaiting_mobile'].map((state) => callOutcome({ live: true, state, transferred: false, flaggedReason: null }).label),
    ];
    for (const text of texts) assert.doesNotMatch(text, /\d/, text);
  });
});

