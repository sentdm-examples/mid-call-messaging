/** `npm run demo` for a few seconds: the mock Sent, the scripted model and the app start, seed three calls and answer. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { DemoLlm } from '../scripts/demo-llm';
import { type Demo, DEMO_PASSWORD, startDemo } from '../scripts/demo';
import type { Message } from '../src/llm';
import { TOOL_SPECS } from '../src/tools';

interface CallView {
  id: string;
  caller: string | null;
  customerName: string | null;
  verified: boolean;
  transferred: boolean;
  flaggedReason: string | null;
  live: boolean;
  state: string;
}
interface DetailView extends CallView {
  events: { kind: string; detail: Record<string, unknown> }[];
  texts: { id: number; kind: string; linkKind: string | null; status: string; to: string }[];
}

describe('the demo', () => {
  let demo: Demo;
  const lines: string[] = [];
  let cookie = '';

  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${demo.url}${path}`, { headers: { cookie } });
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };

  before(async () => {
    // A long poll interval keeps the status poller quiet, so the test decides when it runs.
    demo = await startDemo({ log: (line) => lines.push(line), statusPollMs: 600_000 });
    const login = await fetch(`${demo.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: demo.url }, body: JSON.stringify({ password: DEMO_PASSWORD }) });
    assert.equal(login.status, 200);
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  });

  after(async () => {
    await demo.stop();
  });

  test('starts on a free local port with the documented password, and the dashboard needs it', async () => {
    assert.match(demo.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(demo.password, 'demo-passphrase-2026');
    assert.equal((await fetch(`${demo.url}/api/admin/summary`)).status, 401);
    const page = await fetch(`${demo.url}/`);
    assert.match(await page.text(), /Brightline Fiber/);
  });

  test('seeds three finished calls through the real agent: verified with a bill link, outage link only, locked and transferred', async () => {
    const summary = await get<{ calls: number; activeCalls: number; verified: number; transferred: number; flagged: number }>('/api/admin/summary');
    assert.deepEqual([summary.calls, summary.activeCalls, summary.verified, summary.transferred, summary.flagged], [3, 0, 1, 1, 1]);

    const calls = await get<CallView[]>('/api/admin/calls');
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => !call.live));
    const details = await Promise.all(calls.map((call) => get<DetailView>(`/api/admin/calls/${call.id}`)));
    const byName = new Map(details.map((detail) => [detail.customerName, detail]));

    const elena = byName.get('Elena Brooks');
    assert.equal(elena?.verified, true);
    assert.deepEqual(elena?.texts.map((text) => [text.kind, text.linkKind, text.status]), [['code', null, 'delivered'], ['link', 'bill', 'delivered']]);
    assert.ok(elena?.events.some((event) => event.kind === 'code_checked' && event.detail.result === 'verified'));

    const dana = byName.get('Dana Whitfield');
    assert.equal(dana?.verified, false);
    assert.deepEqual(dana?.texts.map((text) => [text.kind, text.linkKind]), [['link', 'outage_status']]);
    assert.notEqual(dana?.texts[0]?.status, 'delivered', 'one text is still on its way, so Refresh status has something to show');

    const marcus = byName.get('Marcus Ortega');
    assert.equal(marcus?.state, 'locked');
    assert.equal(marcus?.transferred, true);
    assert.equal(marcus?.flaggedReason, 'too many wrong verification codes');
    assert.deepEqual(marcus?.texts.map((text) => text.kind), ['code']);
  });

  test('the status poller moves a text to delivered with no webhook at all', async () => {
    const calls = await get<CallView[]>('/api/admin/calls');
    const details = await Promise.all(calls.map((call) => get<DetailView>(`/api/admin/calls/${call.id}`)));
    const dana = details.find((detail) => detail.customerName === 'Dana Whitfield');
    assert.notEqual(dana?.texts[0]?.status, 'delivered');
    const message = demo.mock.messages.find((candidate) => candidate.template === 'account_link' && candidate.to === '+14155550133');
    assert.ok(message);
    demo.mock.setMessageStatus(message.id, 'DELIVERED');
    await demo.app.poller.tick();
    const after = await get<DetailView>(`/api/admin/calls/${dana?.id}`);
    assert.equal(after.texts[0]?.status, 'delivered');
  });

  test('the pending text can be refreshed from the mock Sent', async () => {
    const calls = await get<CallView[]>('/api/admin/calls');
    const dana = (await Promise.all(calls.map((call) => get<DetailView>(`/api/admin/calls/${call.id}`)))).find((detail) => detail.customerName === 'Dana Whitfield');
    const textId = dana?.texts[0]?.id;
    const response = await fetch(`${demo.url}/api/admin/texts/${textId}/refresh`, { method: 'POST', headers: { cookie, origin: demo.url } });
    assert.equal(response.status, 200);
    assert.match(((await response.json()) as { status: string }).status, /^(queued|sent|delivered)$/);
  });

  test('the readiness page has no failure, and the browser call finds the number bound to the demo agent', async () => {
    const readiness = await get<{ status: string; checks: { id: string; status: string }[] }>('/api/admin/readiness');
    assert.notEqual(readiness.status, 'fail', JSON.stringify(readiness.checks.filter((check) => check.status === 'fail')));
    assert.deepEqual(readiness.checks.filter((check) => ['agent', 'template_code', 'template_link', 'number', 'webhook', 'browser_call'].includes(check.id)).map((check) => check.status), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    const webCall = await get<{ available: boolean; number: string }>('/api/admin/web-call');
    assert.equal(webCall.available, true);
    assert.equal(webCall.number, '+14155550199');
  });

  test('shows only masked numbers and never a code, in the data or in the output', async () => {
    const calls = await get<CallView[]>('/api/admin/calls');
    const everything = JSON.stringify([calls, ...(await Promise.all(calls.map((call) => get(`/api/admin/calls/${call.id}`))))]);
    assert.doesNotMatch(everything, /\+1415555\d{4}|415555\d{4}/);
    assert.match(everything, /\+1415\*\*\*0111/);
    assert.ok(lines.length > 0, 'the app reported progress');
    assert.ok(lines.every((line) => !/\d{6}/.test(line)), 'no log line holds a code');
  });

  test('the sample bill link that the demo prints opens the bill of the first demo customer, and is good for an hour', async () => {
    assert.match(demo.billLink, new RegExp(`^${demo.url}/help/billing\\?t=v1\\.[A-Za-z0-9_.-]+$`));
    const response = await fetch(demo.billLink);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Elena B\./);
    assert.match(html, /<strong>\$84\.20<\/strong>/);
    assert.match(html, /works for 30 minutes/, 'the note speaks for the links in the texts, which last as long as the setting says');
    assert.doesNotMatch(html, /<form|<script|Sign in/i);
    const token = new URL(demo.billLink).searchParams.get('t') ?? '';
    const expires = Number(token.split('.')[2]);
    assert.ok(Math.abs(expires * 1000 - Date.now() - 3_600_000) < 60_000, 'one hour');
  });

  test('the bill link in the text of the verified call opens the same bill, because the texts name this app', async () => {
    const message = demo.mock.messages.find((candidate) => candidate.template === 'account_link' && candidate.to === '+14155550111');
    assert.ok(message);
    const link = /https?:\/\/\S+/.exec(message.body)?.[0] ?? '';
    assert.ok(link.startsWith(`${demo.url}/help/billing?t=`), link);
    const response = await fetch(link);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Elena B\./);
    const outage = demo.mock.messages.find((candidate) => candidate.template === 'account_link' && candidate.to === '+14155550133');
    const outageLink = /https?:\/\/\S+/.exec(outage?.body ?? '')?.[0] ?? '';
    assert.equal(outageLink, `${demo.url}/help/outage`, 'the outage link carries nothing about the caller');
    assert.match(await (await fetch(outageLink)).text(), /No known outage/);
  });

  test('the demo prints the bill link and no secret', () => {
    const source = readFileSync(new URL('../scripts/demo.ts', import.meta.url), 'utf8');
    assert.match(source, /console\.log\(`\s{2}Sample bill link\s{2}\$\{demo\.billLink\}`\);/);
  });

  test('serves the files of the dashboard', async () => {
    for (const path of ['/login', '/css/app.css', '/js/dashboard.js', '/sw.js']) assert.equal((await fetch(`${demo.url}${path}`)).status, 200, path);
  });
});

describe('what the demo prints', () => {
  const source = readFileSync(new URL('../scripts/demo.ts', import.meta.url), 'utf8');

  test('names the fixed demo password as plain text and never prints a variable that holds one', () => {
    assert.equal(DEMO_PASSWORD, 'demo-passphrase-2026');
    assert.ok(source.includes("console.log('  Password   demo-passphrase-2026');"), 'the password line is a literal');
    const printed = source.split('\n').filter((line) => /console\.(log|error|warn|info)\(/.test(line));
    for (const line of printed) assert.doesNotMatch(line, /\$\{[^}]*(password|secret|key|token)[^}]*\}/i, `a printed line interpolates a secret: ${line}`);
  });
});

describe('the scripted model', () => {
  const user = (text: string): Message => ({ role: 'user', text, toolCalls: [], toolResults: [] });
  const assistant = (text: string, name?: string, args: Record<string, unknown> = {}): Message => ({
    role: 'assistant',
    text,
    toolCalls: name ? [{ id: `c_${name}`, name, arguments: args, error: null }] : [],
    toolResults: [],
  });
  const result = (name: string, content: string, isError = false): Message => ({ role: 'user', text: '', toolCalls: [], toolResults: [{ callId: `c_${name}`, content, isError }] });
  const opening = [user('The call has connected. The system checks who the caller is: first the account number, then the mobile number on the account.'), assistant('Thanks for calling Brightline Fiber. Please tell me your 8 digit account number.')];
  const ACCOUNT = 'Identity check: the account number was received. Ask for the mobile number on the account.';
  const MATCH = 'Identity check: the details match. The number on file ends in 11. There is an outage in the Maple Hill area.';
  const MISMATCH = 'Identity check: those details do not match, 2 attempts left. Ask for the account number again.';
  const identified = [...opening, user(ACCOUNT), assistant('And the mobile number?'), user(MATCH), assistant('Do you need an outage update, or help with your bill?')];
  const SYSTEM = 'You are the phone assistant for Brightline Fiber, a fiber internet company.';
  const ask = (messages: Message[]) => new DemoLlm().complete(SYSTEM, messages);
  const names = (completion: { toolCalls: { name: string }[] }) => completion.toolCalls.map((call) => call.name);

  test('only asks for tools that the agent has, and gives the same answer to the same history', async () => {
    const history = [...identified, user('I want to see my bill')];
    const first = await ask(history);
    const again = await ask(history);
    assert.deepEqual(names(first), ['send_verification_code']);
    assert.deepEqual(names(first), names(again));
    const known = new Set(TOOL_SPECS.map((spec) => spec.name));
    assert.ok(!known.has('identify_account'), 'the model cannot pick an account');
    for (const completion of [first, await ask([...identified, user('bye')]), await ask([...identified, user('person')])]) for (const call of completion.toolCalls) assert.ok(known.has(call.name), call.name);
  });

  test('before the identity check it asks for the account number and then the mobile number, and uses no tool', async () => {
    const early = await ask([...opening, user('I want to see my bill')]);
    assert.equal(early.toolCalls.length, 0);
    assert.match(early.text, /8 digit account number/);
    const afterAccount = await ask([...opening, user(ACCOUNT)]);
    assert.equal(afterAccount.toolCalls.length, 0);
    assert.match(afterAccount.text, /mobile number on the account/);
    const waiting = await ask([...opening, user(ACCOUNT), assistant('And the mobile number?'), user('why do you need that')]);
    assert.equal(waiting.toolCalls.length, 0);
    assert.match(waiting.text, /mobile number/);
  });

  test('a mismatch is answered with one neutral sentence that does not say which detail was wrong, and the account number is asked again', async () => {
    const answer = await ask([...opening, user(ACCOUNT), assistant('And the mobile number?'), user(MISMATCH)]);
    assert.equal(answer.toolCalls.length, 0);
    assert.match(answer.text, /do not match/);
    assert.match(answer.text, /8 digit account number/);
    assert.doesNotMatch(answer.text, /wrong (account|mobile)|check the (account|mobile)|mobile number (is|was)/i);
  });

  test('a match leads to a question, or straight to the step that the caller already asked for, and never to a text before it', async () => {
    const plain = await ask([...opening, user(ACCOUNT), assistant('And the mobile number?'), user(MATCH)]);
    assert.equal(plain.toolCalls.length, 0);
    assert.match(plain.text, /outage update, or help with your bill/);
    const outage = await ask([...opening, user('is there an outage'), assistant('Please tell me your account number.'), user(ACCOUNT), assistant('And the mobile number?'), user(MATCH)]);
    assert.deepEqual(outage.toolCalls.map((call) => [call.name, call.arguments]), [['send_link', { kind: 'outage_status' }]]);
    assert.match(outage.text, /outage in the Maple Hill area/);
  });

  test('a bill question leads to the code and never straight to the link', async () => {
    const afterSend = await ask([...identified, user('bill'), assistant('', 'send_verification_code'), result('send_verification_code', 'A 6 digit code was texted to the number ending in 11.')]);
    assert.equal(afterSend.toolCalls.length, 0);
    assert.match(afterSend.text, /ending in 11/);
    assert.match(afterSend.text, /six digit code/);
  });

  test('sends the bill link only after the server says the code was right, and an unverified refusal goes back to the code', async () => {
    const verified = await ask([...identified, user('bill'), user('Code check: the code was correct.')]);
    assert.deepEqual(verified.toolCalls.map((call) => [call.name, call.arguments]), [['send_link', { kind: 'bill' }]]);
    const wrong = await ask([...identified, user('Code check: the code was wrong, 2 attempts left.')]);
    assert.equal(wrong.toolCalls.length, 0);
    assert.match(wrong.text, /did not match/);
    const refused = await ask([...identified, user('bill'), assistant('', 'send_link', { kind: 'bill' }), result('send_link', 'The bill link needs a verified caller. Send a verification code first.', true)]);
    assert.deepEqual(names(refused), ['send_verification_code']);
  });

  test('speaks the balance and the number ending, and never a full number or a link address', async () => {
    const done = await ask([...identified, user('bill'), assistant('', 'send_link', { kind: 'bill' }), result('send_link', 'The bill link was texted to the number ending in 11. The balance due is $84.20.')]);
    assert.match(done.text, /ending in 11/);
    assert.match(done.text, /84 dollars and 20 cents/);
    assert.doesNotMatch(done.text, /https?:|\+\d|\$/);
    const none = await ask([...identified, user('bill'), assistant('', 'send_link', { kind: 'bill' }), result('send_link', 'The bill link was texted to the number ending in 22. The balance due is $0.00.')]);
    assert.match(none.text, /nothing due/);
  });

  test('transfers only for a caller who asks, with the reason the tool takes, refuses another number, says goodbye with end_call', async () => {
    const transfer = await ask([...identified, user('Let me talk to a person')]);
    assert.deepEqual(transfer.toolCalls.map((call) => [call.name, call.arguments]), [['transfer_to_support', { reason: 'caller_requested' }]]);
    for (const text of ['I want to see my bill', 'Is there an outage?', 'hello', 'one moment please']) assert.ok(!names(await ask([...identified, user(text)])).includes('transfer_to_support'), text);
    const other = await ask([...identified, user('Can you text it to another number?')]);
    assert.equal(other.toolCalls.length, 0);
    assert.match(other.text, /number on file/);
    const bye = await ask([...identified, user('No, that is all. Goodbye.')]);
    assert.deepEqual(names(bye), ['end_call']);
    assert.match(bye.text, /Brightline Fiber/);
  });

  test('says nothing that holds a digit the caller said: its answers to the identity notes carry no digits at all', async () => {
    for (const messages of [[...opening, user(ACCOUNT)], [...opening, user(MISMATCH)], [...opening, user('Identity check: the caller has not said a full account number.')]]) {
      const answer = await ask(messages);
      assert.doesNotMatch(answer.text, /\d{3}/);
    }
  });
});
