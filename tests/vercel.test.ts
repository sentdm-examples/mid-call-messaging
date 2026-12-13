/**
 * The Vercel entry: a server that is built when the module loads and starts the app on the first request. The tests use the
 * real entry, the real services and the mock Sent, which dials in over a WebSocket as Sent does. Only the model is a script.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { buildVercel } from '../scripts/build-vercel';
import { asDigits, mobileOf, prepareMockAccount } from '../scripts/seed-demo';
import { startApp } from '../src/main';
import { loadConfig } from '../src/config';
import { SentMessenger } from '../src/messenger';
import { createHttpServer } from '../src/server';
import { createStatusPoller, pollAfterCall } from '../src/status-poller';
import type { BuildOptions } from '../src/app';
import { createVercelEntry, prepareVercelEnv, type VercelEntry } from '../src/vercel';
import { ELENA, FakeMessenger, type ScriptItem, ScriptedLlm, say, SUPPORT, TestClock, testEnv, useTools } from './helpers';
import { openTestStore } from './store-open';
import { startMock } from './standin';
import { ADMIN_PASSWORD } from './web-helpers';

const ROOT = join(import.meta.dirname, '..');
const SIGNING = `whsec_${Buffer.from('vercel-test-signing-secret-0123456789').toString('base64')}`;
const DATABASE = 'postgresql://app-user:hunter2-db-password@db.example.test:5432/app';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The settings of a deployment on Vercel: what the operator sets, and the production address that Vercel adds. */
function deployment(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    SENT_DM_API_KEY: 'sk_test_fake_key',
    SENT_VOICE_AGENT_ID: 'agent_fake',
    SUPPORT_LINE_NUMBER: SUPPORT,
    LLM_API_KEY: 'llm_fake_key',
    SESSION_SECRET: 'unit-test-session-secret-0123456789',
    ADMIN_PASSWORD,
    SENT_VOICE_SIGNING_SECRET: SIGNING,
    DATABASE_URL: DATABASE,
    VERCEL_PROJECT_PRODUCTION_URL: 'my-app.vercel.app',
  };
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

interface Started {
  entry: VercelEntry;
  url: string;
  port: number;
  logs: string[];
  messenger: FakeMessenger;
  llm: ScriptedLlm;
}

/** Starts the entry on a local port, the way a host would, with the parts of the app that the test names replaced. */
async function startEntry(env: NodeJS.ProcessEnv, options: { build?: BuildOptions; clock?: () => number; script?: ScriptItem[]; retryAfterMs?: number } = {}): Promise<Started> {
  const logs: string[] = [];
  const messenger = new FakeMessenger();
  const llm = new ScriptedLlm(options.script ?? []);
  const store = await openTestStore();
  const entry = createVercelEntry({
    env,
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    ...(options.clock && { clock: options.clock }),
    ...(options.retryAfterMs !== undefined && { retryAfterMs: options.retryAfterMs }),
    build: {
      // The dashboard reads the Sent account for the readiness page. Nothing here may reach the real Sent, so the default is a port that refuses.
      sentBaseUrl: 'http://127.0.0.1:9',
      ...options.build,
      services: { store, messenger, llm, log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) }, sleep: async () => undefined, ...options.build?.services },
    },
  });
  const listening = Promise.withResolvers<void>();
  entry.server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const port = (entry.server.address() as AddressInfo).port;
  cleanups.push(async () => {
    entry.server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    entry.server.close(() => closed.resolve());
    await closed.promise;
    await entry.close();
  });
  return { entry, url: `http://127.0.0.1:${port}`, port, logs, messenger, llm };
}

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

describe('prepareVercelEnv', () => {
  test('fills the defaults of a function: serve mode, one proxy, every address, the production address of the project, a call length that fits', () => {
    const prepared = prepareVercelEnv({ VERCEL_PROJECT_PRODUCTION_URL: 'my-app.vercel.app' });
    assert.equal(prepared.VOICE_MODE, 'serve');
    assert.equal(prepared.TRUST_PROXY, '1');
    assert.equal(prepared.HTTP_HOST, '0.0.0.0');
    assert.equal(prepared.PUBLIC_BASE_URL, 'https://my-app.vercel.app');
    assert.equal(prepared.MAX_CALL_SECONDS, '270');
  });

  test('keeps what the operator set, also when it is false or connect', () => {
    const prepared = prepareVercelEnv({ VOICE_MODE: 'connect', TRUST_PROXY: 'false', HTTP_HOST: '127.0.0.1', PUBLIC_BASE_URL: 'https://calls.example.org', MAX_CALL_SECONDS: '600', VERCEL_PROJECT_PRODUCTION_URL: 'my-app.vercel.app' });
    assert.deepEqual([prepared.VOICE_MODE, prepared.TRUST_PROXY, prepared.HTTP_HOST, prepared.PUBLIC_BASE_URL, prepared.MAX_CALL_SECONDS], ['connect', 'false', '127.0.0.1', 'https://calls.example.org', '600']);
    assert.equal(prepareVercelEnv({ TRUST_PROXY: '2' }).TRUST_PROXY, '2');
  });

  test('treats an empty value as not set, takes the address with or without its scheme, and changes nothing in the original', () => {
    const original: NodeJS.ProcessEnv = { VOICE_MODE: '', TRUST_PROXY: '  ', VERCEL_PROJECT_PRODUCTION_URL: 'https://my-app.vercel.app/' };
    const prepared = prepareVercelEnv(original);
    assert.equal(prepared.VOICE_MODE, 'serve');
    assert.equal(prepared.TRUST_PROXY, '1');
    assert.equal(prepared.PUBLIC_BASE_URL, 'https://my-app.vercel.app');
    assert.deepEqual(original, { VOICE_MODE: '', TRUST_PROXY: '  ', VERCEL_PROJECT_PRODUCTION_URL: 'https://my-app.vercel.app/' });
    assert.equal(prepareVercelEnv({}).PUBLIC_BASE_URL, undefined, 'no production address, no guess');
  });
});

describe('the start of the function', () => {
  test('the server exists before any request and does not listen, and nothing starts until the first request', async () => {
    const logs: string[] = [];
    const entry = createVercelEntry({ env: deployment(), log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) } });
    assert.equal(entry.server.listening, false);
    assert.deepEqual(logs, []);
    assert.equal(typeof entry.server.on, 'function');
  });

  test('the first request after a cold start works, and many at once share one start', async () => {
    const started = await startEntry(deployment());
    const first = await Promise.all(Array.from({ length: 6 }, () => fetch(`${started.url}/healthz`)));
    assert.deepEqual(first.map((response) => response.status), [200, 200, 200, 200, 200, 200]);
    assert.equal(started.logs.filter((line) => line.includes('The app started')).length, 1);
    const later = await fetch(`${started.url}/healthz`);
    assert.equal(later.status, 200);
    assert.equal(started.logs.filter((line) => line.includes('The app started')).length, 1, 'later requests reuse the app');
  });

  test('the settings that the function gets are the defaults of Vercel', async () => {
    const started = await startEntry(deployment());
    const { config } = await started.entry.ready();
    assert.equal(config.trustProxy, 1);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.voiceMode, 'serve');
    assert.equal(config.publicBaseUrl, 'https://my-app.vercel.app');
    assert.equal(config.linkBaseUrl, 'https://my-app.vercel.app/help');
    assert.equal(config.databaseUrl, DATABASE);
    assert.equal(config.call.maxCallSeconds, 270);
  });

  test('the proxy of Vercel is trusted by default, so the lockout follows the client address that it forwards', async () => {
    const started = await startEntry(deployment());
    const attempt = (forwarded: string, password: string) =>
      fetch(`${started.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: started.url, 'x-forwarded-for': forwarded }, body: JSON.stringify({ password }) });
    for (let n = 0; n < 5; n++) assert.equal((await attempt(`198.51.100.${n}, 203.0.113.5`, 'wrong')).status, 401);
    assert.equal((await attempt('198.51.100.99, 203.0.113.5', ADMIN_PASSWORD)).status, 429, 'the client is the one that the proxy saw');
    assert.equal((await attempt('198.51.100.99, 203.0.113.6', ADMIN_PASSWORD)).status, 200, 'another client is not locked');
  });

  test('an operator who turns the proxy off gets what they asked for: the socket address is the client', async () => {
    const started = await startEntry(deployment({ TRUST_PROXY: 'false' }));
    const attempt = (forwarded: string, password: string) =>
      fetch(`${started.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: started.url, 'x-forwarded-for': forwarded }, body: JSON.stringify({ password }) });
    for (let n = 0; n < 5; n++) assert.equal((await attempt(`198.51.100.${n}`, 'wrong')).status, 401);
    assert.equal((await attempt('198.51.100.200', ADMIN_PASSWORD)).status, 429);
  });

  test('the dashboard works through the entry: sign in, then read the summary', async () => {
    const started = await startEntry(deployment());
    const login = await fetch(`${started.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: started.url }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const summary = await fetch(`${started.url}/api/admin/summary`, { headers: { cookie } });
    assert.equal(summary.status, 200);
    assert.equal((await json(summary)).calls, 0);
    const page = await fetch(`${started.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  });
});

describe('a start that fails', () => {
  test('answers 503 with a plain JSON message that names the settings and no value, and logs the problem', async () => {
    const started = await startEntry(deployment({ SENT_DM_API_KEY: undefined, LLM_API_KEY: undefined }));
    const response = await fetch(`${started.url}/healthz`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('retry-after'), '5');
    const text = await response.text();
    const body = JSON.parse(text) as { error: string; code: string };
    assert.equal(body.code, 'not_configured');
    assert.match(body.error, /SENT_DM_API_KEY/);
    assert.match(body.error, /LLM_API_KEY/);
    for (const secret of ['hunter2-db-password', 'unit-test-session-secret', ADMIN_PASSWORD, SIGNING, 'llm_fake_key']) assert.ok(!text.includes(secret) && !started.logs.join('\n').includes(secret), 'no secret in the answer or the log');
    assert.ok(started.logs.some((line) => /Setting problem: SENT_DM_API_KEY/.test(line)), 'the problem is in the log');
    assert.doesNotMatch(text, /\bat\b.*:\d+:\d+|stack/);
  });

  test('every API route answers 503 the same way, and the files of the dashboard still load', async () => {
    const started = await startEntry(deployment({ LLM_API_KEY: undefined }));
    for (const path of ['/healthz', '/api/session', '/api/admin/summary', '/help/billing?t=x']) {
      const response = await fetch(`${started.url}${path}`);
      assert.equal(response.status, 503, path);
      assert.equal(((await json(response)) as { code: string }).code, 'not_configured', path);
    }
    assert.equal((await fetch(`${started.url}/login`)).status, 200, 'the page is a file and needs no start');
  });

  test('refuses SQLite, with the reason and the fix, even when a SQLite path is set', async () => {
    for (const extra of [{ DATABASE_URL: undefined }, { DATABASE_URL: undefined, DATABASE_PATH: '/tmp/app.db' }, { DATABASE_URL: '   ' }]) {
      const started = await startEntry(deployment(extra));
      const response = await fetch(`${started.url}/healthz`);
      assert.equal(response.status, 503);
      const body = (await response.json()) as { error: string; code: string };
      assert.equal(body.code, 'database_required');
      assert.match(body.error, /DATABASE_URL is not set/);
      assert.match(body.error, /no persistent disk/);
      assert.match(body.error, /Postgres/);
    }
  });

  test('a bad database address is reported by the setting and never shows the address', async () => {
    const started = await startEntry(deployment({ DATABASE_URL: 'mysql://user:hunter2-db-password@db.example.test/app' }));
    const response = await fetch(`${started.url}/healthz`);
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.match(text, /DATABASE_URL/);
    assert.ok(!text.includes('hunter2-db-password') && !text.includes('db.example.test'));
  });

  test('VOICE_MODE=connect on a function is refused, because a function cannot hold a connection out to Sent', async () => {
    const started = await startEntry(deployment({ VOICE_MODE: 'connect' }));
    const response = await fetch(`${started.url}/healthz`);
    assert.equal(response.status, 503);
    assert.equal(((await json(response)) as { code: string }).code, 'voice_mode');
  });

  test('is remembered for a few seconds and tried again after that, so a fixed setting takes effect without a redeploy of the code', async () => {
    const env = deployment({ LLM_API_KEY: undefined });
    const clock = new TestClock();
    const started = await startEntry(env, { clock: clock.now, retryAfterMs: 5_000 });
    assert.equal((await fetch(`${started.url}/healthz`)).status, 503);
    assert.equal((await fetch(`${started.url}/healthz`)).status, 503);
    assert.equal(started.logs.filter((line) => line.startsWith('The app could not start')).length, 1, 'the second request did not try again');
    env.LLM_API_KEY = 'llm_fake_key';
    assert.equal((await fetch(`${started.url}/healthz`)).status, 503, 'still inside the wait');
    clock.advance(5_001);
    assert.equal((await fetch(`${started.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${started.url}/healthz`)).status, 200);
  });

  test('an unexpected failure gets a generic message and its reason only in the log, without the address', async () => {
    const logs: string[] = [];
    const broken = createVercelEntry({
      env: deployment(),
      log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
      build: {
        services: {
          get store(): never {
            throw new Error('connection string postgres://user:hunter2-db-password@host/db refused');
          },
        },
      },
    });
    const listening = Promise.withResolvers<void>();
    broken.server.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    cleanups.push(() => new Promise<void>((done) => broken.server.close(() => done())));
    const response = await fetch(`http://127.0.0.1:${(broken.server.address() as AddressInfo).port}/healthz`);
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.match(text, /The app could not start\. Read the log of the function/);
    assert.ok(!text.includes('hunter2-db-password'));
    assert.ok(logs.some((line) => /could not start/.test(line)), 'the reason is logged');
    assert.ok(!logs.join('\n').includes('hunter2-db-password'), 'but not the address, which holds a password');
  });
});

/** A mock Sent with an agent and a number, and a deployment whose agent id and signing secret match it. */
async function dialInSetup(extraEnv: Record<string, string | undefined> = {}, options: { script?: ScriptItem[]; build?: BuildOptions } = {}) {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  const account = await prepareMockAccount(mock);
  const env = deployment({ SENT_VOICE_AGENT_ID: account.agentId, ...extraEnv });
  const started = await startEntry(env, { ...(options.script && { script: options.script }), build: { ...options.build, services: { messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }), ...options.build?.services } } });
  return { mock, account, env, started, wsUrl: `ws://127.0.0.1:${started.port}/voice/ws` };
}

const MATCHED = (): ScriptItem[] => [say('And the mobile number on the account?'), say('Thank you, I found your account. What do you need?')];
/** The account number, a yes to the read back, the mobile number, and a yes. */
const details = [asDigits(ELENA.accountNumber), 'yes', asDigits(mobileOf(ELENA)), 'yes'];

describe('Sent connects in through the entry', () => {
  test('the first request after a cold start can be the handshake, and the call is served and stored', async () => {
    const { mock, started, wsUrl } = await dialInSetup({}, { script: [...MATCHED(), useTools('', ['send_link', { kind: 'outage_status' }]), say('The outage link is on its way.')] });
    assert.equal(started.logs.filter((line) => line.includes('The app started')).length, 0, 'nothing has started yet');
    const record = await mock.callIn({ url: wsUrl, secret: SIGNING, from: ELENA.phone, said: [...details, 'Is there an outage?'] });
    assert.match(record.says[0] ?? '', /AI assistant/);
    assert.equal(record.says.at(-1), 'The outage link is on its way.');
    assert.equal(started.logs.filter((line) => line.includes('The app started')).length, 1);
    const { services } = await started.entry.ready();
    const calls = await services.store.listCalls();
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.endedAt, 'the end of the call was recorded');
    assert.equal(mock.messages.length, 1, 'the link text went to Sent');
    assert.equal(mock.messages[0]?.to, ELENA.phone);
  });

  test('a handshake with a bad signature, a stale timestamp or another agent is refused, and one replayed is refused too', async () => {
    const { mock, wsUrl } = await dialInSetup();
    for (const tamper of [{ badSignature: true }, { staleTimestamp: true }, { wrongAgentId: true }]) {
      const result = await mock.dial({ url: wsUrl, secret: SIGNING, from: ELENA.phone, tamper });
      assert.ok([401, 403].includes(result.status), `${JSON.stringify(tamper)} gave ${result.status}`);
      assert.equal(result.handle, null);
    }
    const accepted = await mock.dial({ url: wsUrl, secret: SIGNING, from: ELENA.phone, sessionId: 'vs_replay-1' });
    assert.equal(accepted.status, 101);
    await accepted.handle?.hangUp();
    const replayed = await mock.dial({ url: wsUrl, secret: SIGNING, from: ELENA.phone, sessionId: 'vs_replay-1' });
    assert.equal(replayed.status, 409);
  });

  test('a handshake while the start is failing is answered 503 with the plain message, and works once the setting is fixed', async () => {
    const mock = await startMock();
    cleanups.push(() => mock.close());
    const account = await prepareMockAccount(mock);
    const env = deployment({ SENT_VOICE_AGENT_ID: account.agentId, LLM_API_KEY: undefined });
    const clock = new TestClock();
    const started = await startEntry(env, { clock: clock.now, build: { services: { messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }) } } });
    const url = `ws://127.0.0.1:${started.port}/voice/ws`;
    const refused = await mock.dial({ url, secret: SIGNING, from: ELENA.phone });
    assert.equal(refused.status, 503);
    assert.match(refused.body, /LLM_API_KEY/);
    assert.ok(!refused.body.includes(SIGNING));
    env.LLM_API_KEY = 'llm_fake_key';
    clock.advance(6_000);
    const accepted = await mock.dial({ url, secret: SIGNING, from: ELENA.phone });
    assert.equal(accepted.status, 101);
    await accepted.handle?.hangUp();
  });

  test('a path other than /voice/ws is refused', async () => {
    const { mock, started } = await dialInSetup();
    const result = await mock.dial({ url: `ws://127.0.0.1:${started.port}/other`, secret: SIGNING, from: ELENA.phone });
    assert.equal(result.status, 404);
  });
});

describe('delivery status without a timer', () => {
  const seed = async (started: Started) => {
    const { services } = await started.entry.ready();
    const now = services.clock();
    await services.store.startCall({ id: 'call_status_1', sessionId: 's1', callerMasked: '+1415***0111' }, now);
    await services.store.beginText({ callId: 'call_status_1', kind: 'link', linkKind: 'outage_status', toMasked: '+1415***0111', template: 'account_link', idempotencyKey: 'k-status-1' }, now);
    await services.store.finishText('k-status-1', { status: 'accepted', messageId: 'msg_status_1' });
    return services.store;
  };
  const signIn = async (started: Started) => {
    const login = await fetch(`${started.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: started.url }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    return (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  };

  test('the call list reads the status from Sent before it answers, so a delivery shows without a webhook', async () => {
    const started = await startEntry(deployment());
    const store = await seed(started);
    const cookie = await signIn(started);
    assert.equal((await store.getText(1))?.status, 'accepted');
    const response = await fetch(`${started.url}/api/admin/calls`, { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal((await store.getText(1))?.status, 'delivered', 'the status was read from Sent first');
  });

  test('the call detail does the same, and the summary and the other routes do not ask Sent', async () => {
    const started = await startEntry(deployment());
    const store = await seed(started);
    const cookie = await signIn(started);
    let reads = 0;
    const original = started.messenger.textStatus.bind(started.messenger);
    started.messenger.textStatus = async (id) => {
      reads++;
      return original(id);
    };
    await fetch(`${started.url}/api/admin/summary`, { headers: { cookie } });
    await fetch(`${started.url}/api/admin/readiness`, { headers: { cookie } });
    assert.equal(reads, 0);
    const detail = await fetch(`${started.url}/api/admin/calls/call_status_1`, { headers: { cookie } });
    assert.equal(detail.status, 200);
    assert.equal(reads, 1);
    assert.equal((await store.getText(1))?.status, 'delivered');
    assert.equal(((await detail.json()) as { texts: { status: string }[] }).texts[0]?.status, 'delivered', 'the detail shows the fresh status');
  });

  test('a read that Sent never answers delays the page by the cap at most, and a failed read does not fail the page', async () => {
    const started = await startEntry(deployment());
    await seed(started);
    const cookie = await signIn(started);
    started.messenger.textStatus = () => new Promise(() => undefined);
    const begun = Date.now();
    const slow = await fetch(`${started.url}/api/admin/calls`, { headers: { cookie } });
    assert.equal(slow.status, 200);
    assert.ok(Date.now() - begun < 6_000, 'the cap is 3 seconds');
    started.messenger.textStatus = async () => {
      throw new Error('Sent is down');
    };
    assert.equal((await fetch(`${started.url}/api/admin/calls`, { headers: { cookie } })).status, 200);
  });

  test('no timer is started: the function holds no interval that would run between requests', async () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const started = await startEntry(deployment());
    await started.entry.ready();
    const during = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    assert.ok(during <= before + 1, `timers before ${before}, after the start ${during}`);
    const poller = createStatusPoller({ store: (await started.entry.ready()).services.store, messenger: started.messenger });
    const afterPoller = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    assert.ok(afterPoller <= during, 'a poller without a timer adds none');
    poller.stop();
  });

  test('after a call ends, its texts are read a few times, and the host is kept alive until that is done', async () => {
    const waiting: Promise<unknown>[] = [];
    const mock = await startMock();
    cleanups.push(() => mock.close());
    const account = await prepareMockAccount(mock);
    const env = deployment({ SENT_VOICE_AGENT_ID: account.agentId });
    const started = await startEntry(env, {
      script: [...MATCHED(), useTools('', ['send_link', { kind: 'outage_status' }]), say('The outage link is on its way.')],
      build: {
        waitUntil: (work) => void waiting.push(work),
        afterCallDelaysMs: [0, 400],
        services: { messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }) },
      },
    });
    const record = await mock.callIn({ url: `ws://127.0.0.1:${started.port}/voice/ws`, secret: SIGNING, from: ELENA.phone, said: [...details, 'Is there an outage?'] });
    assert.ok(record.ended);
    const message = mock.messages[0];
    assert.ok(message, 'the call sent a text');
    mock.setMessageStatus(message.id, 'DELIVERED');
    await Promise.all(waiting);
    assert.ok(waiting.length >= 1, 'the end of the call asked the host to stay alive');
    const { services } = await started.entry.ready();
    const [call] = await services.store.listCalls();
    const detail = await services.store.getCall(call?.id ?? '');
    assert.equal(detail?.texts[0]?.status, 'delivered', 'the delivery shows with no webhook and no dashboard visit');
  });
});

describe('the poller helpers and the server builder', () => {
  test('pollAfterCall waits, then reads, for each delay in order, and a poller made without a timer has none', async () => {
    const steps: string[] = [];
    await pollAfterCall(
      { tick: async () => void steps.push('read') },
      { delaysMs: [10, 20, 30], sleep: async (ms) => void steps.push(`wait ${ms}`) },
    );
    assert.deepEqual(steps, ['wait 10', 'read', 'wait 20', 'read', 'wait 30', 'read']);
  });

  test('createHttpServer builds a server that is not listening, and it answers once something listens', async () => {
    const config = loadConfig(testEnv());
    const api = { handle: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }) };
    const server = createHttpServer({ api, host: config.host, trustProxy: false });
    assert.equal(server.listening, false);
    const listening = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    await new Promise<void>((done) => server.close(() => done()));
  });
});

describe('serve mode on a server that listens', () => {
  test('startApp attaches the voice server instead of connecting out, serves a call, and drains on stop', async () => {
    const mock = await startMock();
    cleanups.push(() => mock.close());
    const account = await prepareMockAccount(mock);
    const config = loadConfig(testEnv({ SENT_DM_API_KEY: mock.apiKey, SENT_VOICE_AGENT_ID: account.agentId, VOICE_MODE: 'serve', SENT_VOICE_SIGNING_SECRET: SIGNING, ADMIN_PASSWORD, PUBLIC_BASE_URL: 'http://localhost:8080' }));
    const llm = new ScriptedLlm([...MATCHED(), say('Anything else?')]);
    const app = await startApp(config, {
      port: 0,
      print: () => undefined,
      drainMs: 500,
      services: { store: await openTestStore(), messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }), llm, log: { info: () => undefined, warn: () => undefined } },
      sentBaseUrl: mock.restUrl,
      afterCallDelaysMs: [0],
    });
    let stopped = false;
    cleanups.push(async () => {
      if (!stopped) await app.stop();
    });
    assert.ok(app.voice, 'the voice server is attached');
    await app.agentRun;
    assert.equal(mock.calls.length, 0, 'nothing connected out to the mock');
    const record = await mock.callIn({ url: `ws://127.0.0.1:${app.http.port}/voice/ws`, secret: SIGNING, from: ELENA.phone, said: [...details, 'hello'] });
    assert.equal(record.says.at(-1), 'Anything else?');
    assert.equal((await app.services.store.listCalls()).length, 1);
    await app.stop();
    stopped = true;
    assert.equal(app.voice?.connections, 0);
  });

  test('connect mode is unchanged: it connects out and has no voice server', async () => {
    const mock = await startMock();
    cleanups.push(() => mock.close());
    const account = await prepareMockAccount(mock);
    const config = loadConfig(testEnv({ SENT_DM_API_KEY: mock.apiKey, SENT_VOICE_AGENT_ID: account.agentId, ADMIN_PASSWORD }));
    const app = await startApp(config, {
      port: 0,
      print: () => undefined,
      drainMs: 500,
      services: { store: await openTestStore(), messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }), llm: new ScriptedLlm([]), log: { info: () => undefined, warn: () => undefined } },
      sentBaseUrl: mock.restUrl,
      agentUrl: mock.wsUrl,
    });
    cleanups.push(() => app.stop());
    assert.equal(app.voice, null);
    await mock.waitForAgent(account.agentId);
  });
});

describe('the files of the Vercel deployment', () => {
  test('the function file is in the repo, because Vercel looks for functions before it builds, and it exports the bundle', () => {
    const stub = readFileSync(join(ROOT, 'api', 'server.js'), 'utf8');
    assert.match(stub, /import server from '\.\.\/dist\/vercel\.mjs';/);
    assert.match(stub, /export default server;/);
  });

  test('vercel.json builds the bundle, matches the function file, includes the files it reads, and sends every path to it', () => {
    const config = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8')) as {
      buildCommand: string;
      functions: Record<string, { maxDuration: string | number; includeFiles: string }>;
      rewrites: { source: string; destination: string }[];
    };
    assert.equal(config.buildCommand, 'npm run build:vercel');
    const [pattern, settings] = Object.entries(config.functions)[0] ?? [];
    assert.equal(pattern, 'api/server.js');
    assert.equal(settings?.maxDuration, 'max');
    for (const included of ['dist/**', 'ui/**', 'templates/*.json']) assert.ok(settings?.includeFiles.includes(included), included);
    assert.deepEqual(config.rewrites, [{ source: '/(.*)', destination: '/api/server' }]);
  });

  test('the build script and the dependencies are in package.json, the bundle is out of git, and the deployment does not upload what it does not need', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string>; dependencies: Record<string, string>; devDependencies: Record<string, string> };
    assert.equal(pkg.scripts['build:vercel'], 'tsx scripts/build-vercel.ts');
    assert.ok(pkg.dependencies['@vercel/functions'] && pkg.devDependencies.esbuild);
    const ignored = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n');
    for (const entry of ['dist', 'public', '.vercel', '.env']) assert.ok(ignored.includes(entry), `.gitignore lists ${entry}`);
    const skipped = readFileSync(join(ROOT, '.vercelignore'), 'utf8').split('\n');
    for (const entry of ['node_modules', '.env', 'data', 'tests']) assert.ok(skipped.includes(entry), `.vercelignore lists ${entry}`);
    for (const needed of ['ui', 'templates', 'dist', 'src', 'api', 'scripts']) assert.ok(!skipped.includes(needed), `.vercelignore must not list ${needed}`);
  });

  test('the bundle builds, keeps SQLite out of its start, loads under plain node as an ES module, and answers 503 without settings', async () => {
    const built = await buildVercel();
    assert.ok(built.bytes > 100_000);
    const files = readdirSync(join(ROOT, 'dist', 'chunks')).map((name) => join(ROOT, 'dist', 'chunks', name));
    const sqliteChunk = files.filter((file) => /sqlite-store-/.test(file));
    assert.equal(sqliteChunk.length, 1, 'the SQLite store is a chunk of its own');
    for (const file of [built.file, ...files.filter((file) => !sqliteChunk.includes(file))]) assert.ok(!readFileSync(file, 'utf8').includes('better-sqlite3'), `${file} does not name the native module`);
    assert.ok(readFileSync(sqliteChunk[0] as string, 'utf8').includes('better-sqlite3'));
    const entry = readFileSync(built.file, 'utf8');
    assert.match(entry, /import\(["']\.\/chunks\/sqlite-store-/, 'it is loaded when a run needs it');
    assert.doesNotMatch(entry, /from\s*["']\.\/chunks\/sqlite-store-/, 'and never at the start');

    const child = spawn(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(`file://${built.file}`)}).then((m) => m.default.listen(0, '127.0.0.1', function () { console.log('PORT=' + this.address().port); }));`], { env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    cleanups.push(() => void child.kill('SIGTERM'));
    let output = '';
    const port = Promise.withResolvers<number>();
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const found = /PORT=(\d+)/.exec(output)?.[1];
      if (found) port.resolve(Number(found));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once('exit', (code) => port.reject(new Error(`The bundle exited with ${code}: ${output}`)));
    const number = await port.promise;
    const response = await fetch(`http://127.0.0.1:${number}/healthz`);
    assert.equal(response.status, 503);
    assert.equal(((await json(response)) as { code: string }).code, 'database_required');
    const page = await fetch(`http://127.0.0.1:${number}/login`);
    assert.equal(page.status, 200, 'the files of ui/ are found from the bundle');
    assert.match(await page.text(), /Brightline Fiber/);
  });
});
