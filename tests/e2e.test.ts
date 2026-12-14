/**
 * End to end: the real services, the real agent and the real router talk to the mock Sent over HTTP and a WebSocket.
 * Only the language model is a script. Each test starts its own mock, store and agent.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { asDigits, lastCodeTexted, mobileOf, prepareMockAccount } from '../scripts/seed-demo';
import type { CallRecord, MockSent } from '../scripts/mock-sent';
import { createAgent, type MidCallAgent } from '../src/agent';
import { createBillToken } from '../src/links';
import { startServer } from '../src/server';
import { createApi, type Api } from '../src/api';
import { loadConfig } from '../src/config';
import { LLMError } from '../src/llm';
import { SentMessenger } from '../src/messenger';
import { createServices, type Services } from '../src/services';
import { DEMO_CUSTOMERS } from '../src/customers';
import type { CustomerRecord } from '../src/store';
import { ELENA, type ScriptItem, ScriptedLlm, say, SUPPORT, spell, TestClock, TOM, testEnv, useTools } from './helpers';
import { openTestStore, rawRows } from './store-open';
import { messageEvent, ORIGIN, ADMIN_PASSWORD, WEBHOOK_SECRET } from './web-helpers';
import { startMock } from './standin';
import { signedHeaders } from '../scripts/sign';

interface Stack {
  mock: MockSent;
  services: Services;
  llm: ScriptedLlm;
  api: Api;
  agent: MidCallAgent;
  logs: string[];
  /** Plays a call and waits until the app has recorded its end. */
  call(from: string | null, said: Parameters<MockSent['call']>[0]['said']): Promise<CallRecord>;
  /** Posts the delivery event of every text the mock holds through the router, signed as Sent signs it. */
  deliverAll(status?: string): Promise<void>;
  /** Signs in to the dashboard and reads a route. */
  dashboard<T>(path: string): Promise<T>;
  stop(): Promise<void>;
}

const stacks: Stack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.stop();
});

async function startStack(script: ScriptItem[], options: { env?: Record<string, string>; clock?: () => number } = {}): Promise<Stack> {
  const mock = await startMock();
  const account = await prepareMockAccount(mock);
  const config = loadConfig(
    testEnv({ SENT_DM_API_KEY: mock.apiKey, SENT_VOICE_AGENT_ID: account.agentId, ADMIN_PASSWORD, WEBHOOK_SECRET, ...options.env }),
  );
  const logs: string[] = [];
  const llm = new ScriptedLlm(script);
  const services = await createServices(config, {
    messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }),
    llm,
    store: await openTestStore(),
    ...(options.clock && { clock: options.clock }),
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    sleep: async () => undefined,
  });
  const api = createApi({ services });
  const agent = createAgent(services, { url: mock.wsUrl });
  const running = agent.run();
  running.catch(() => undefined);
  await mock.waitForAgent(account.agentId);

  let cookie = '';
  const request = (path: string, init: RequestInit = {}) => api.handle(new Request(`${ORIGIN}${path}`, { ...init, headers: { host: 'localhost:8080', ...init.headers } }), { remoteAddress: '203.0.113.9' });

  const stack: Stack = {
    mock,
    services,
    llm,
    api,
    agent,
    logs,
    async call(from, said) {
      const record = await mock.call({ from, said });
      // The end of the call reaches the app over the WebSocket after the mock has finished, and nothing else signals it, so this polls the store.
      for (let tries = 0; tries < 100 && !(await services.store.getCall(record.callId))?.endedAt; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok((await services.store.getCall(record.callId))?.endedAt, 'the app recorded the end of the call');
      return record;
    },
    async deliverAll(status = 'DELIVERED') {
      for (const message of mock.messages) {
        const raw = JSON.stringify(messageEvent(message.id, status));
        const response = await request('/webhooks/sent', { method: 'POST', headers: signedHeaders(WEBHOOK_SECRET, raw, Math.floor(Date.now() / 1000)), body: raw });
        assert.equal(response.status, 200);
      }
    },
    async dashboard<T>(path: string) {
      if (!cookie) {
        const login = await request('/api/login', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
        cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
      }
      const response = await request(path, { headers: { cookie } });
      assert.equal(response.status, 200, path);
      return (await response.json()) as T;
    },
    async stop() {
      agent.stop();
      await running.catch(() => undefined);
      await services.close();
      await mock.close();
    },
  };
  stacks.push(stack);
  return stack;
}

const PARAM = 'code';
const DANA = DEMO_CUSTOMERS[2] as CustomerRecord;
const codeFor = (stack: Stack, phone: string) => lastCodeTexted(stack.mock, phone, PARAM) ?? '000000';
const readBack = (stack: Stack, phone: string) => () => asDigits(codeFor(stack, phone));
/** A wrong code that is never the real one. */
const wrongCode = (stack: Stack, phone: string, step: number) => () => asDigits(String((Number(codeFor(stack, phone)) + step) % 1_000_000).padStart(6, '0'));

/** What the caller says first: the account number, a yes to the read back, the mobile number on the account, and a yes. */
const details = (customer: CustomerRecord = ELENA, mobile: string = mobileOf(customer)) => [asDigits(customer.accountNumber), 'yes', asDigits(mobile), 'yes'];
/** The model's side of a match: it asks for the mobile number, then for what the caller needs. */
const MATCHED = (): ScriptItem[] => [say('And the mobile number on the account?'), say('Thank you, I found your account. What do you need?')];
/** The model's side of a mismatch. */
const MISMATCHED = (): ScriptItem[] => [say('And the mobile number on the account?'), say('I am sorry, those details do not match. Please tell me your 8 digit account number again.')];

interface DetailView {
  id: string;
  verified: boolean;
  transferred: boolean;
  flaggedReason: string | null;
  state: string;
  caller: string | null;
  events: { kind: string; detail: Record<string, unknown> }[];
  texts: { id: number; kind: string; linkKind: string | null; status: string; to: string }[];
}
interface SummaryView {
  callsToday: number;
  verified: number;
  transferred: number;
  flagged: number;
  textsDelivered: number;
}

const kinds = (detail: DetailView) => detail.events.map((event) => event.kind);

/** True when the wanted kinds occur in this order, with anything between them. */
function inOrder(have: string[], want: string[]): boolean {
  let at = 0;
  for (const kind of have) if (kind === want[at]) at++;
  return at === want.length;
}

const latest = async (stack: Stack): Promise<DetailView> => {
  const [first] = await stack.dashboard<{ id: string }[]>('/api/admin/calls');
  return stack.dashboard<DetailView>(`/api/admin/calls/${first?.id}`);
};

describe('a verified call', () => {
  const script = (): ScriptItem[] => [
    ...MATCHED(),
    useTools('', ['send_verification_code']),
    say('I texted a code to the number ending in 11. Please read it to me.'),
    useTools('', ['send_link', { kind: 'bill' }]),
    say('The bill link is on its way to your phone.'),
  ];

  test('the caller says the account number and the mobile number, reads back the code, gets the bill link, and the dashboard shows the call', async () => {
    const stack = await startStack(script());
    const record = await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);

    assert.match(record.says[0] ?? '', /AI assistant/, 'the greeting says that the agent is an AI');
    assert.match(record.says[0] ?? '', /8 digit account number/, 'and asks for the account number');
    assert.equal(record.says.at(-1), 'The bill link is on its way to your phone.');
    assert.equal(record.transferredTo, null);
    assert.ok(record.ended, 'the call ended');

    const texts = stack.mock.messages;
    assert.deepEqual(texts.map((message) => message.template), ['verification_code', 'account_link']);
    assert.ok(texts.every((message) => message.to === ELENA.phone));
    assert.match(texts[0]?.body ?? '', /\d{6}/);
    assert.match(texts[1]?.body ?? '', /\/billing\?t=v1\.[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]{43}/);
    const keys = stack.mock.requests.filter((request) => request.method === 'POST' && request.path === '/v3/messages').map((request) => request.headers['idempotency-key']);
    assert.equal(new Set(keys).size, 2, 'each send has its own idempotency key');
    assert.ok(keys.every((key) => key && key.length > 5));

    await stack.deliverAll();
    const summary = await stack.dashboard<SummaryView>('/api/admin/summary');
    assert.equal(summary.callsToday, 1);
    assert.equal(summary.verified, 1);
    assert.equal(summary.textsDelivered, 2);

    const detail = await latest(stack);
    assert.ok(inOrder(kinds(detail), ['call_started', 'identity_step', 'identified', 'identity_checked', 'code_sent', 'code_checked', 'link_sent', 'ended']), kinds(detail).join(', '));
    assert.equal(detail.events.find((event) => event.kind === 'identified')?.detail.by, 'account_and_mobile');
    assert.deepEqual(detail.events.find((event) => event.kind === 'identity_checked')?.detail, { result: 'match' });
    assert.equal(detail.events.find((event) => event.kind === 'code_checked')?.detail.result, 'verified');
    assert.equal(detail.verified, true);
    assert.equal(detail.caller, '+1415***0111');
    assert.deepEqual(detail.texts.map((text) => [text.kind, text.linkKind, text.status, text.to]), [
      ['code', null, 'delivered', '+1415***0111'],
      ['link', 'bill', 'delivered', '+1415***0111'],
    ]);
  });

  test('digits said as words work for the account number, the mobile number and the code', async () => {
    const stack = await startStack(script());
    await stack.call(ELENA.phone, [spell(ELENA.accountNumber), 'yes', spell(mobileOf(ELENA)), 'yes', 'I need my bill', () => spell(codeFor(stack, ELENA.phone))]);
    assert.deepEqual(stack.mock.messages.map((message) => message.template), ['verification_code', 'account_link']);
  });

  test('the mobile number may carry the country code, and the caller ID need not be the number on file', async () => {
    const stack = await startStack(script());
    await stack.call(DANA.phone, [asDigits(ELENA.accountNumber), 'yes', asDigits(`1${mobileOf(ELENA)}`), 'yes', 'I need my bill', readBack(stack, ELENA.phone)]);
    assert.deepEqual(stack.mock.messages.map((message) => message.to), [ELENA.phone, ELENA.phone]);
  });

  test('the Refresh status route reads the status from Sent and records it', async () => {
    const stack = await startStack(script());
    await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    const before = await latest(stack);
    const textsBefore = before.texts;
    assert.ok(textsBefore.every((text) => text.status !== 'delivered'));
    const first = stack.mock.messages[0];
    assert.ok(first);
    stack.mock.setMessageStatus(first.id, 'DELIVERED');
    const login = await stack.api.handle(new Request(`${ORIGIN}/api/login`, { method: 'POST', headers: { host: 'localhost:8080', origin: ORIGIN }, body: JSON.stringify({ password: ADMIN_PASSWORD }) }), {});
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const refreshed = await stack.api.handle(new Request(`${ORIGIN}/api/admin/texts/${textsBefore[0]?.id}/refresh`, { method: 'POST', headers: { host: 'localhost:8080', origin: ORIGIN, cookie } }), {});
    assert.equal(refreshed.status, 200);
    assert.equal(((await refreshed.json()) as { status: string }).status, 'delivered');
    const after = await latest(stack);
    assert.deepEqual(after.texts.map((text) => text.status), ['delivered', after.texts[1]?.status]);
  });
});

describe('the identity check', () => {
  test('three details that do not match lock the call, flag it and transfer it to the support line, and nothing is texted', async () => {
    const stack = await startStack([...MISMATCHED(), ...MISMATCHED(), say('And the mobile number on the account?')]);
    const wrong = '4155550999';
    const record = await stack.call(ELENA.phone, [...details(ELENA, wrong), ...details(ELENA, wrong), ...details(ELENA, wrong)]);

    assert.equal(record.transferredTo, SUPPORT);
    assert.match(record.says.at(-1) ?? '', /support line/);
    assert.equal(stack.mock.messages.length, 0, 'no text, not even a code');
    assert.equal(stack.llm.calls.length, 5, 'the third mismatch was handled by the server, without asking the model');

    const summary = await stack.dashboard<SummaryView>('/api/admin/summary');
    assert.equal(summary.flagged, 1);
    assert.equal(summary.transferred, 1);
    const detail = await latest(stack);
    assert.equal(detail.state, 'locked');
    assert.equal(detail.transferred, true);
    assert.equal(detail.flaggedReason, 'too many details that do not match');
    assert.deepEqual(detail.events.filter((event) => event.kind === 'identity_checked').map((event) => event.detail), [
      { result: 'mismatch', attempt: 1 },
      { result: 'mismatch', attempt: 2 },
      { result: 'mismatch', attempt: 3 },
    ]);
    assert.ok(inOrder(kinds(detail), ['identity_checked', 'identity_checked', 'identity_checked', 'locked', 'transfer_requested', 'transferred', 'ended']), kinds(detail).join(', '));
    assert.ok(!kinds(detail).includes('identified'));
  });

  test('an unknown account number and a wrong mobile number look the same to the model and in the timeline', async () => {
    const stack = await startStack([...MISMATCHED(), ...MISMATCHED()]);
    await stack.call(ELENA.phone, details({ ...ELENA, accountNumber: '99999999' }, mobileOf(ELENA)));
    await stack.call(ELENA.phone, details(ELENA, '4155550999'));

    const notes = stack.llm.calls.map((call) => call.messages.at(-1)?.text).filter((text) => text?.includes('do not match'));
    assert.equal(notes.length, 2);
    assert.equal(notes[0], notes[1], 'the same note');
    assert.equal(notes[0], 'Identity check: those details do not match, 2 attempts left. Ask for the account number again.');
    const requests = stack.llm.calls.filter((call) => call.messages.at(-1)?.text.includes('do not match')).map((call) => JSON.stringify(call.messages));
    assert.equal(requests[0], requests[1], 'the whole history that the model sees is the same');

    const [newer, older] = await stack.dashboard<{ id: string }[]>('/api/admin/calls');
    const [a, b] = await Promise.all([older, newer].map((call) => stack.dashboard<DetailView>(`/api/admin/calls/${call?.id}`)));
    assert.deepEqual(a?.events.map((event) => [event.kind, event.detail]).filter(([kind]) => kind !== 'call_started'), b?.events.map((event) => [event.kind, event.detail]).filter(([kind]) => kind !== 'call_started'));
    assert.deepEqual([a?.state, b?.state], ['awaiting_account', 'awaiting_account']);
    assert.equal(stack.mock.messages.length, 0);
  });

  test('a caller who reads a number that is not the one on the account gets nothing, even when the model tries to send', async () => {
    const stack = await startStack([
      say('And the mobile number on the account?'),
      useTools('', ['send_link', { kind: 'outage_status' }]),
      say('I cannot send that yet. Please tell me your 8 digit account number.'),
    ]);
    await stack.call(TOM.phone, details(ELENA, mobileOf(TOM)));
    assert.equal(stack.mock.messages.length, 0);
    const results = stack.llm.calls.at(-1)?.messages.flatMap((message) => message.toolResults.map((result) => result.content)).join(' ');
    assert.match(results ?? '', /not identified yet/);
  });

  test('a code or a link asked for before the identity check is refused, whatever the model asks', async () => {
    const stack = await startStack([
      useTools('', ['send_verification_code']),
      useTools('', ['send_link', { kind: 'bill' }]),
      useTools('', ['send_link', { kind: 'outage_status' }]),
      say('I need your account number first.'),
    ]);
    await stack.call(ELENA.phone, ['Please just text me the bill link']);
    assert.equal(stack.mock.messages.length, 0);
    assert.equal(stack.mock.requests.filter((request) => request.path === '/v3/messages').length, 0, 'Sent was not asked to send anything');
    const detail = await latest(stack);
    assert.deepEqual(detail.texts, []);
  });

  test('texts go to the number on file, never to the caller ID or to a number that the model names', async () => {
    const stack = await startStack([
      ...MATCHED(),
      useTools('', ['send_link', { kind: 'outage_status', to: DANA.phone, phone: DANA.phone }]),
      say('The link is on its way.'),
      say('And the mobile number on the account?'),
      useTools('', ['send_link', { kind: 'outage_status', to: TOM.phone }]),
      say('I cannot send that yet.'),
    ]);
    const first = await stack.call(DANA.phone, [...details(), 'Is there an outage? My internet is down.']);
    const second = await stack.call(TOM.phone, details(ELENA, mobileOf(TOM)));

    assert.notEqual(first.from, ELENA.phone);
    assert.equal(stack.mock.messages.length, 1);
    for (const message of stack.mock.messages) assert.equal(message.to, ELENA.phone, `${message.template} went to the number on file`);
    assert.equal(second.from, TOM.phone);
    assert.ok(stack.mock.requests.filter((request) => request.path === '/v3/messages').every((request) => !JSON.stringify(request.body).includes(DANA.phone) && !JSON.stringify(request.body).includes(TOM.phone)));
  });

  test('an identified call can get the outage link with no code', async () => {
    const stack = await startStack([...MATCHED(), useTools('', ['send_link', { kind: 'outage_status' }]), say('The outage link is on its way.')]);
    await stack.call(ELENA.phone, [...details(), 'Is there an outage?']);
    assert.deepEqual(stack.mock.messages.map((message) => message.template), ['account_link']);
    assert.match(stack.mock.messages[0]?.body ?? '', /\/outage Thank you/);
  });
});

describe('the code', () => {
  test('three wrong codes lock the call, transfer it to the support line and flag it', async () => {
    const stack = await startStack([
      ...MATCHED(),
      useTools('', ['send_verification_code']),
      say('I texted a code. Please read it.'),
      say('That did not match. Please read it again.'),
      say('That did not match. Please read it again.'),
    ]);
    const record = await stack.call(TOM.phone, [...details(TOM), 'I want to pay my bill', wrongCode(stack, TOM.phone, 1), wrongCode(stack, TOM.phone, 2), wrongCode(stack, TOM.phone, 3)]);

    assert.equal(record.transferredTo, SUPPORT);
    assert.match(record.says.at(-1) ?? '', /support line/);
    assert.equal(stack.mock.messages.filter((message) => message.template === 'account_link').length, 0, 'no link text exists');
    assert.equal(stack.llm.calls.length, 6, 'the third wrong code was handled by the server, without asking the model');

    const summary = await stack.dashboard<SummaryView>('/api/admin/summary');
    assert.equal(summary.flagged, 1);
    assert.equal(summary.transferred, 1);
    assert.equal(summary.verified, 0);
    const detail = await latest(stack);
    assert.equal(detail.state, 'locked');
    assert.equal(detail.transferred, true);
    assert.equal(detail.flaggedReason, 'too many wrong verification codes');
    assert.deepEqual(detail.events.filter((event) => event.kind === 'code_checked').map((event) => event.detail.result), ['wrong', 'wrong', 'locked']);
    assert.ok(inOrder(kinds(detail), ['identified', 'code_sent', 'code_checked', 'code_checked', 'code_checked', 'locked', 'transfer_requested', 'transferred', 'ended']), kinds(detail).join(', '));
  });

  test('the right code after two wrong ones still verifies the call', async () => {
    const stack = await startStack([
      ...MATCHED(),
      useTools('', ['send_verification_code']),
      say('I texted a code.'),
      say('Not a match.'),
      say('Not a match.'),
      useTools('', ['send_link', { kind: 'bill' }]),
      say('Sent.'),
    ]);
    await stack.call(TOM.phone, [...details(TOM), 'bill please', wrongCode(stack, TOM.phone, 1), wrongCode(stack, TOM.phone, 2), readBack(stack, TOM.phone)]);
    assert.deepEqual(stack.mock.messages.map((message) => message.template), ['verification_code', 'account_link']);
    const summary = await stack.dashboard<SummaryView>('/api/admin/summary');
    assert.equal(summary.verified, 1);
    assert.equal(summary.flagged, 0);
  });
});

describe('the bill link before the code', () => {
  test('is refused, whatever the model asks, and no link text exists', async () => {
    const stack = await startStack([...MATCHED(), useTools('', ['send_link', { kind: 'bill' }]), say('I need to send a code first.')]);
    const record = await stack.call(ELENA.phone, [...details(), 'Just text me the bill link']);
    assert.equal(stack.mock.messages.length, 0, 'nothing was texted');
    assert.equal(record.says.at(-1), 'I need to send a code first.');
    const results = stack.llm.calls.at(-1)?.messages.flatMap((message) => message.toolResults.map((result) => result.content)).join(' ');
    assert.match(results ?? '', /needs a verified caller/);
    const detail = await latest(stack);
    assert.deepEqual(detail.texts, []);
    assert.ok(kinds(detail).includes('link_refused'));
  });

  test('is refused while a code is waiting and has not been read back', async () => {
    const stack = await startStack([...MATCHED(), useTools('', ['send_verification_code']), useTools('Here is the link.', ['send_link', { kind: 'bill' }]), say('The link needs the code first.')]);
    await stack.call(ELENA.phone, [...details(), 'I need my bill']);
    assert.deepEqual(stack.mock.messages.map((message) => message.template), ['verification_code']);
  });

  test('a wrong code does not unlock it either', async () => {
    const stack = await startStack([
      ...MATCHED(),
      useTools('', ['send_verification_code']),
      say('I texted a code.'),
      useTools('', ['send_link', { kind: 'bill' }]),
      say('That code was not right, so I cannot send the link.'),
    ]);
    await stack.call(ELENA.phone, [...details(), 'bill please', wrongCode(stack, ELENA.phone, 7)]);
    assert.deepEqual(stack.mock.messages.map((message) => message.template), ['verification_code']);
  });
});

describe('transfers', () => {
  test('the agent cannot transfer a call that nobody asked to transfer', async () => {
    const stack = await startStack([
      ...MATCHED(),
      useTools('', ['transfer_to_support', { reason: 'caller_requested' }]),
      useTools('', ['transfer_to_support', { reason: 'cannot_help' }]),
      say('I can help with an outage or your bill. Which one do you need?'),
    ]);
    const record = await stack.call(ELENA.phone, [...details(), 'hello there']);
    assert.equal(record.transferredTo, null);
    assert.match(record.says.at(-1) ?? '', /outage or your bill/);
    const detail = await latest(stack);
    assert.equal(detail.transferred, false);
    assert.deepEqual(detail.events.filter((event) => event.kind === 'transfer_refused').map((event) => event.detail.reason), ['caller_requested', 'cannot_help']);
    assert.ok(!kinds(detail).includes('transferred'));
  });

  test('a caller who asks for a person is put through', async () => {
    const stack = await startStack([...MATCHED(), useTools('Of course.', ['transfer_to_support', { reason: 'caller_requested' }])]);
    const record = await stack.call(ELENA.phone, [...details(), 'Can I talk to a person please']);
    assert.equal(record.transferredTo, SUPPORT);
    const detail = await latest(stack);
    assert.equal(detail.transferred, true);
    assert.ok(inOrder(kinds(detail), ['identified', 'transfer_requested', 'transferred', 'ended']));
  });
});

describe('the language model fails', () => {
  test('the caller hears an apology, the call goes to the support line, and the dashboard shows why', async () => {
    const stack = await startStack([new LLMError('connection', 'The model could not be reached.')]);
    const record = await stack.call(ELENA.phone, ['Hello, is anyone there?']);
    assert.match(record.says.join(' '), /I am sorry, I am having trouble on my side/);
    assert.equal(record.transferredTo, SUPPORT);
    assert.equal(stack.mock.messages.length, 0);

    const detail = await latest(stack);
    assert.ok(inOrder(kinds(detail), ['llm_error', 'transfer_requested', 'transferred', 'ended']), kinds(detail).join(', '));
    assert.equal(detail.events.find((event) => event.kind === 'llm_error')?.detail.kind, 'connection');
    assert.equal(detail.transferred, true);
    assert.ok(stack.logs.some((line) => /language model failed/.test(line)));
  });

  test('an outage that comes after the identity check still ends in an apology and a transfer', async () => {
    const stack = await startStack([...MATCHED(), new LLMError('timeout', 'The model took too long.')]);
    const record = await stack.call(ELENA.phone, [...details(), 'I need my bill']);
    assert.equal(record.transferredTo, SUPPORT);
    assert.match(record.says.join(' '), /trouble on my side/);
  });
});

describe('what the model, the store and the logs hold', () => {
  const SCRIPT = (): ScriptItem[] => [
    ...MATCHED(),
    useTools('', ['send_verification_code']),
    say('I texted a code to the number ending in 11. Please read it to me.'),
    useTools('', ['send_link', { kind: 'bill' }]),
    say('The bill link is on its way to your phone.'),
  ];

  test('the account number, the mobile number and the code appear only in the text to the caller and in the customer record', async () => {
    // The caller ID is another person's number, so the number on the account never appears as a caller ID in a row.
    const stack = await startStack(SCRIPT());
    const record = await stack.call(DANA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    await stack.deliverAll();
    const code = codeFor(stack, ELENA.phone);
    assert.match(code, /^\d{6}$/);
    assert.ok(stack.mock.messages[0]?.body.includes(code), 'the text to the caller carries the code');

    const secrets = [code, ELENA.accountNumber, mobileOf(ELENA), asDigits(code), asDigits(ELENA.accountNumber), asDigits(mobileOf(ELENA)), spell(code), spell(ELENA.accountNumber), spell(mobileOf(ELENA))];
    const holds = (text: string) => secrets.filter((secret) => text.includes(secret));

    assert.ok(stack.llm.calls.length >= 6);
    assert.deepEqual(holds(stack.llm.seen), [], 'the model was never shown a digit the caller said');
    // The server reads the account number back aloud for the caller to confirm, so the spoken lines may carry that one reading.
    const spoken = holds(record.says.join(' ')).filter((secret) => secret !== asDigits(ELENA.accountNumber));
    assert.deepEqual(spoken, [], 'the agent says no more than the read back of the account number and the end of the number on file');

    const tables = ['customers', 'calls', 'call_events', 'codes', 'texts', 'rate_events', 'webhook_events'];
    for (const name of tables) {
      const rows = JSON.stringify(await rawRows(stack.services.store, `SELECT * FROM ${name}`));
      // The customer record is the data that the app looks the caller up in. Nothing else may hold the details.
      if (name !== 'customers') assert.deepEqual(holds(rows), [], `the table ${name} holds a digit that the caller said`);
      assert.ok(!rows.includes(code), `the table ${name} holds the code`);
    }
    const codes = await rawRows<{ hash: string }>(stack.services.store, 'SELECT hash FROM codes');
    assert.equal(codes.length, 1);
    assert.match(codes[0]?.hash ?? '', /^[0-9a-f]{64}$/, 'only an HMAC of the code is stored');

    assert.ok(stack.logs.length > 0);
    for (const line of stack.logs) assert.deepEqual(holds(line), [], `a log line holds a digit that the caller said: ${line}`);
    const everything = JSON.stringify([
      await stack.dashboard('/api/admin/calls'),
      await latest(stack),
      await stack.dashboard('/api/admin/summary'),
      await stack.dashboard('/api/admin/readiness'),
    ]);
    assert.deepEqual(holds(everything), []);
    assert.ok(!everything.includes(ELENA.phone.slice(2)), 'no full number on the dashboard');
  });

  test('digits of a mismatch and of a wrong code are not stored or logged either', async () => {
    const stack = await startStack([...MISMATCHED(), say('And the mobile number on the account?'), say('That did not match.'), say('That did not match.')]);
    await stack.call(DANA.phone, [asDigits('77777777'), asDigits('4155550777')]);
    const everything = [stack.llm.seen, ...stack.logs, JSON.stringify(await stack.dashboard('/api/admin/calls')), JSON.stringify(await latest(stack))].join('\n');
    assert.ok(!everything.includes('77777777') && !everything.includes('7 7 7 7 7 7 7 7') && !everything.includes('4155550777'));
  });

  test('a wrong code the caller reads is not stored or logged', async () => {
    const stack = await startStack([...MATCHED(), useTools('', ['send_verification_code']), say('I texted a code.'), say('That did not match.')]);
    await stack.call(ELENA.phone, [...details(), 'bill please', () => '7 7 7 7 7 7']);
    const everything = [stack.llm.seen, ...stack.logs, JSON.stringify(await stack.dashboard('/api/admin/calls'))].join('\n');
    assert.ok(!everything.includes('777777') && !everything.includes('7 7 7 7 7 7'));
  });
});

describe('the read back of the details', () => {
  const ACCOUNT_READ_BACK = `I heard ${asDigits(ELENA.accountNumber)}. Is that right?`;
  const MOBILE_READ_BACK = `I heard a number ending in ${asDigits(mobileOf(ELENA).slice(-4))}. Is that right?`;
  const BILL = (): ScriptItem[] => [
    ...MATCHED(),
    useTools('', ['send_verification_code']),
    say('I texted a code to the number ending in 11. Please read it to me.'),
    useTools('', ['send_link', { kind: 'bill' }]),
    say('The bill link is on its way to your phone.'),
  ];
  const steps = (detail: DetailView) => detail.events.filter((event) => event.kind === 'identity_step').map((event) => event.detail.step);

  test('the agent reads the account number and the end of the mobile number back, and the timeline holds each step', async () => {
    const stack = await startStack(BILL());
    const record = await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);

    assert.ok(record.says.includes(ACCOUNT_READ_BACK), record.says.join(' | '));
    assert.ok(record.says.includes(MOBILE_READ_BACK), record.says.join(' | '));
    assert.ok(!record.says.some((line) => line.includes(asDigits(mobileOf(ELENA)))), 'only the last four digits of the mobile number are read back');
    assert.ok(record.says.indexOf(ACCOUNT_READ_BACK) < record.says.indexOf(MOBILE_READ_BACK));

    const detail = await latest(stack);
    assert.deepEqual(steps(detail), ['account_confirming', 'account_confirmed', 'mobile_confirming', 'mobile_confirmed']);
    assert.deepEqual(detail.events.find((event) => event.kind === 'identity_checked')?.detail, { result: 'match' });
    assert.ok(inOrder(kinds(detail), ['identity_step', 'identity_step', 'identity_step', 'identity_step', 'identified', 'identity_checked', 'code_sent', 'code_checked', 'link_sent', 'ended']), kinds(detail).join(', '));
    assert.equal(detail.verified, true);
    assert.equal(stack.llm.calls.length, 6, 'the read backs and the yes answers did not reach the model');
  });

  test('a no to the account read back asks for the account number again, is no mismatch, and the call still verifies', async () => {
    const stack = await startStack(BILL());
    const record = await stack.call(ELENA.phone, [asDigits('12345678'), 'no', ...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);

    assert.ok(record.says.includes('I heard 1 2 3 4 5 6 7 8. Is that right?'), record.says.join(' | '));
    assert.equal(record.says.filter((line) => line === 'Sorry about that. Please say the account number again.').length, 1);
    assert.ok(record.says.includes(ACCOUNT_READ_BACK));

    const detail = await latest(stack);
    assert.deepEqual(steps(detail), ['account_confirming', 'account_rejected', 'account_confirming', 'account_confirmed', 'mobile_confirming', 'mobile_confirmed']);
    assert.equal(detail.events.filter((event) => event.kind === 'identity_checked' && event.detail.result === 'mismatch').length, 0, 'identity mismatches stays 0');
    assert.equal(detail.verified, true);
    assert.equal(detail.state, 'verified');
    assert.equal(record.says.at(-1), 'The bill link is on its way to your phone.');
  });

  test('a request for the account number gets the fixed refusal once, with no call to the model', async () => {
    const stack = await startStack([]);
    const record = await stack.call(ELENA.phone, ['Can you give me my account number so I can see my bill']);

    const refusal = 'I cannot give out an account number or a password on a call. Your account number is on your bill and in your account email. I can connect you to support to reset your password if you like.';
    assert.equal(record.says.filter((line) => line === refusal).length, 1, record.says.join(' | '));
    assert.equal(stack.llm.calls.length, 0, 'the model was not asked');
    const detail = await latest(stack);
    assert.equal(detail.events.filter((event) => event.kind === 'credential_request_refused').length, 1);
    assert.equal(detail.verified, false);
    assert.equal(stack.mock.messages.length, 0);
  });

  test('no read back line and no digits that the caller said reach the logs, the stored events or the model', async () => {
    const stack = await startStack(BILL());
    const record = await stack.call(DANA.phone, [asDigits('12345678'), 'no', ...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    await stack.deliverAll();

    const readBackLines = record.says.filter((line) => /^I heard .*Is that right\?$/.test(line));
    assert.equal(readBackLines.length, 3);
    const detail = await latest(stack);
    const stored = JSON.stringify([detail, await stack.dashboard('/api/admin/calls')]);
    const places = [...stack.logs, stack.llm.seen, stored];

    const said = [ELENA.accountNumber, mobileOf(ELENA), '12345678'];
    const forms = said.flatMap((digits) => [digits, asDigits(digits), spell(digits)]);
    for (const place of places) {
      for (const line of readBackLines) assert.ok(!place.includes(line), `a read back line was kept: ${line}`);
      for (const form of forms) assert.ok(!place.includes(form), `digits that the caller said were kept: ${form.length} chars`);
      // Whatever the format, no whole reading that the caller said survives, even with spaces or dashes between the digits.
      const squeezed = place.replace(/[\s-]+/g, '');
      for (const digits of said) assert.ok(!squeezed.includes(digits), 'a whole reading was kept');
    }
  });
});

describe('the page that the text opens', () => {
  /** The links name this app, as a real run with PUBLIC_BASE_URL does. */
  const env = { PUBLIC_BASE_URL: 'http://localhost:8080' };
  const BILL_FLOW = (): ScriptItem[] => [
    ...MATCHED(),
    useTools('', ['send_verification_code']),
    say('I texted a code to the number ending in 11. Please read it to me.'),
    useTools('', ['send_link', { kind: 'bill' }]),
    say('The bill link is on its way to your phone.'),
  ];
  const linkIn = (stack: Stack, template = 'account_link') => /https?:\/\/\S+/.exec(stack.mock.messages.find((message) => message.template === template)?.body ?? '')?.[0] ?? '';
  const open = (stack: Stack, link: string) => {
    const url = new URL(link);
    return stack.api.handle(new Request(`${ORIGIN}${url.pathname}${url.search}`, { headers: { host: 'localhost:8080' } }), {});
  };

  test('after a verified call the link in the text opens the bill of the caller, with the right holder and amount', async () => {
    const stack = await startStack(BILL_FLOW(), { env });
    await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    const link = linkIn(stack);
    assert.match(link, /^http:\/\/localhost:8080\/help\/billing\?t=v1\.[A-Za-z0-9_.-]+$/);

    const response = await open(stack, link);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Elena B\./);
    assert.match(html, /<strong>\$84\.20<\/strong>/, 'the amount due is the balance that the agent spoke of');
    assert.match(html, /Sample bill from the mid-call-messaging repo/);
    assert.match(html, /works for 30 minutes/);
    assert.doesNotMatch(html, /<form|<input|<script|Sign in/i);

    const token = new URL(link).searchParams.get('t') ?? '';
    assert.ok(!html.includes(token), 'the token is not on the page');
    assert.ok(!html.includes(ELENA.phone) && !html.includes(ELENA.phone.slice(2)) && !html.includes(ELENA.accountNumber), 'no phone number, no full account number');
    assert.doesNotMatch(html, /\d{8,}/, 'no run of eight digits');
  });

  test('a link that was altered, or that is past its time, gets the plain 410, and so does a link for a customer who is not there', async () => {
    const clock = new TestClock();
    clock.time = Date.now();
    const stack = await startStack(BILL_FLOW(), { env, clock: clock.now });
    await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    const link = linkIn(stack);
    const url = new URL(link);
    const token = url.searchParams.get('t') ?? '';
    const [version = '', id = '', expires = '', signature = ''] = token.split('.');
    const withToken = (changed: string) => `${url.origin}${url.pathname}?t=${encodeURIComponent(changed)}`;

    const bodies = new Set<string>();
    for (const bad of [`${version}.${id}.${expires}.${signature.slice(0, -2)}AA`, `${version}.${id}.${Number(expires) + 3600}.${signature}`, `${version}.${Buffer.from(TOM.id, 'utf8').toString('base64url')}.${expires}.${signature}`, createBillToken(ELENA.id, 'not-the-secret-of-this-app', clock.now(), 600_000), createBillToken('cus_gone', stack.services.config.linkSecret, clock.now(), 600_000)]) {
      const response = await open(stack, withToken(bad));
      assert.equal(response.status, 410, bad.slice(0, 24));
      bodies.add(await response.text());
    }
    assert.equal((await open(stack, link)).status, 200, 'the real link still works');

    clock.advance(stack.services.config.linkTtlMinutes * 60_000 + 60_000);
    const late = await open(stack, link);
    assert.equal(late.status, 410, 'after the time of the link');
    bodies.add(await late.text());
    assert.equal(bodies.size, 1, 'every reason gives the same page');
    assert.match([...bodies][0] ?? '', /This link has expired or is not valid\. Call the help desk again and ask for a new one\./);
  });

  test('a token for one customer never shows another, in either direction', async () => {
    const stack = await startStack(BILL_FLOW(), { env });
    await stack.call(ELENA.phone, [...details(), 'I need to look at my bill', readBack(stack, ELENA.phone)]);
    const elena = await (await open(stack, linkIn(stack))).text();
    const tomLink = `http://localhost:8080/help/billing?t=${createBillToken(TOM.id, stack.services.config.linkSecret, Date.now(), 600_000)}`;
    const tom = await (await open(stack, tomLink)).text();
    assert.match(elena, /Elena B\./);
    assert.doesNotMatch(elena, /Tom|Navarro/);
    assert.match(tom, /Tom N\./);
    assert.match(tom, /<strong>\$0\.00<\/strong>/);
    assert.doesNotMatch(tom, /Elena|Brooks|84\.20/);
  });

  test('the outage link opens without a token, and both pages carry the headers over a real socket', async () => {
    const outage = await startStack([...MATCHED(), useTools('', ['send_link', { kind: 'outage_status' }]), say('The outage link is on its way.')], { env });
    await outage.call(ELENA.phone, [...details(), 'Is there an outage?']);
    const outageLink = linkIn(outage);
    assert.equal(outageLink, 'http://localhost:8080/help/outage', 'the outage link carries no token and nothing about the caller');

    const server = await startServer({ api: outage.api, host: '127.0.0.1', port: 0, trustProxy: false, closeGraceMs: 200 });
    try {
      const page = await fetch(`http://127.0.0.1:${server.port}${new URL(outageLink).pathname}`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /No known outage/);
      const token = createBillToken(ELENA.id, outage.services.config.linkSecret, Date.now(), 600_000);
      const bill = await fetch(`http://127.0.0.1:${server.port}/help/billing?t=${token}`);
      assert.equal(bill.status, 200);
      assert.equal(bill.headers.get('cache-control'), 'no-store');
      assert.equal(bill.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(bill.headers.get('x-robots-tag'), 'noindex');
      assert.match(bill.headers.get('content-security-policy') ?? '', /default-src 'self'/);
      assert.equal(bill.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(bill.headers.get('x-frame-options'), 'DENY');
      await bill.arrayBuffer();
    } finally {
      await server.close();
    }
  });
});
