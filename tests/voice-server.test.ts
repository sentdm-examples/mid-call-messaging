/**
 * Sent connects in (`VOICE_MODE=serve`). The frame tests use a fake agent behind the real voice server and a plain
 * WebSocket client that plays Sent. The call tests run the real MidCallAgent, the real services and a scripted model
 * against the mock Sent, which dials the app, and compare the outcomes with the same calls over connect out.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import type { MockSent } from '../scripts/mock-sent';
import { asDigits, lastCodeTexted, mobileOf, prepareMockAccount } from '../scripts/seed-demo';
import { signBody } from '../scripts/sign';
import { createAgent, type MidCallAgent, type SessionLike } from '../src/agent';
import { loadConfig } from '../src/config';
import type { LLM } from '../src/llm';
import { SentMessenger } from '../src/messenger';
import { openStore } from '../src/open-store';
import { createServices, type Services } from '../src/services';
import { maskPhone } from '../src/phone';
import { MAX_FRAME_BYTES, attachVoiceServer, checkHandshake, VOICE_PATH, type VoiceServer } from '../src/voice-server';
import { ELENA, type ScriptItem, ScriptedLlm, say, SUPPORT, TOM, testEnv, useTools } from './helpers';
import { startMock } from './standin';

const SECRET = `whsec_${Buffer.from('voice-test-signing-secret-0123456789').toString('base64')}`;
const AGENT = 'agent_00000000-0000-4000-8000-000000000001';
const SESSION = 'vs_00000000-0000-4000-8000-0000000000a1';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// A client that plays Sent over a plain WebSocket

interface Wire {
  ws: WebSocket;
  frames: Json[];
  closed: Promise<{ code: number }>;
  send(frame: Json): void;
  /** Resolves with the first frame of this type that has not been taken yet. */
  next(type: string): Promise<Json>;
}

function handshakeHeaders(options: { secret?: string; agentId?: string; sessionId?: string; seconds?: number } = {}): Record<string, string> {
  const agentId = options.agentId ?? AGENT;
  const seconds = options.seconds ?? Math.floor(Date.now() / 1000);
  return {
    'X-Webhook-ID': agentId,
    'X-Webhook-Event-ID': options.sessionId ?? SESSION,
    'X-Webhook-Timestamp': String(seconds),
    'X-Webhook-Signature': signBody(options.secret ?? SECRET, agentId, seconds, ''),
  };
}

function connectWire(url: string, headers: Record<string, string> = handshakeHeaders()): Promise<Wire> {
  const ws = new WebSocket(url, 'sent.voice.v1', { headers });
  const frames: Json[] = [];
  const taken = new Set<Json>();
  const waiting: Array<() => void> = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    frames.push(JSON.parse(data.toString()) as Json);
    for (const wake of waiting.splice(0)) wake();
  });
  const closed = new Promise<{ code: number }>((resolve) => ws.once('close', (code) => resolve({ code })));
  const wire: Wire = {
    ws,
    frames,
    closed,
    send: (frame) => ws.send(JSON.stringify(frame)),
    async next(type) {
      for (;;) {
        const found = frames.find((frame) => frame.type === type && !taken.has(frame));
        if (found) {
          taken.add(found);
          return found;
        }
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
  };
  cleanups.push(() => ws.terminate());
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(wire));
    ws.once('error', reject);
    ws.once('unexpected-response', (_request, response) => reject(new Error(`refused with ${response.statusCode}`)));
  });
}

/** The status the server answers a handshake with. */
function refusedWith(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const ws = new WebSocket(url, 'sent.voice.v1', { headers });
  return new Promise((resolve, reject) => {
    ws.once('open', () => reject(new Error('the server accepted the handshake')));
    ws.once('error', () => undefined);
    ws.once('unexpected-response', (_request, response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
}

// ---------------------------------------------------------------------------------------------
// A fake agent behind the real voice server

class FakeAgent {
  readonly sessions: SessionLike[] = [];
  readonly heard: Array<{ text: string; correction?: boolean }> = [];
  readonly finished: string[] = [];
  private readonly waiters: Array<() => void> = [];

  private changed(): void {
    for (const wake of this.waiters.splice(0)) wake();
  }

  async startSession(session: SessionLike): Promise<void> {
    this.sessions.push(session);
    this.changed();
  }

  hear(_session: SessionLike, said: { text: string; correction?: boolean }): void {
    this.heard.push(said);
    this.changed();
  }

  async finishSession(_session: SessionLike, reason: string): Promise<void> {
    this.finished.push(reason);
    this.changed();
  }

  async until(condition: () => boolean): Promise<void> {
    while (!condition()) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
}

interface Bare {
  agent: FakeAgent;
  voice: VoiceServer;
  server: Server;
  url: string;
  logs: string[];
}

async function startBare(options: { handshakeTimeoutMs?: number; toolTimeoutMs?: number; store?: Services['store'] } = {}): Promise<Bare> {
  const agent = new FakeAgent();
  const logs: string[] = [];
  const server = createServer();
  const voice = attachVoiceServer(server, {
    agent,
    config: { voiceAgentId: AGENT, voiceSigningSecret: SECRET },
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await voice.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { agent, voice, server, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}${VOICE_PATH}`, logs };
}

const START = (overrides: Json = {}): Json => ({
  type: 'session.start',
  session_id: SESSION,
  call_id: 'call_00000000-0000-4000-8000-0000000000a1',
  agent_id: AGENT,
  direction: 'inbound',
  from: { kind: 'number', value: ELENA.phone },
  to: { kind: 'number', value: '+14155550199' },
  session_type: 'text',
  started_at: '2026-12-10T12:00:00Z',
  ...overrides,
});

/** Opens a connection and starts the session, and waits until the fake agent has it. */
async function startedCall(bare: Bare, headers?: Record<string, string>): Promise<Wire> {
  const wire = await connectWire(bare.url, headers);
  wire.send({ type: 'connection.ready', protocol_version: '1.0.0', heartbeat_interval_ms: 5000, max_sessions: 1 });
  wire.send(START());
  await bare.agent.until(() => bare.agent.sessions.length === 1);
  return wire;
}

/** A ping that has been answered shows that every frame before it was read. */
async function synced(wire: Wire, ts = Date.now()): Promise<void> {
  wire.send({ type: 'ping', ts });
  const pong = await wire.next('pong');
  assert.equal(pong.ts, ts);
}

describe('the handshake', () => {
  test('checkHandshake accepts a signed handshake and says which part failed otherwise', () => {
    const now = Math.floor(Date.now() / 1000);
    const lower = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    const check = (headers: Record<string, string>) => checkHandshake(lower(headers), { secret: SECRET, agentId: AGENT, nowSeconds: now });
    assert.deepEqual(check(handshakeHeaders()), { ok: true, sessionId: SESSION });
    assert.deepEqual(check(handshakeHeaders({ secret: `whsec_${Buffer.from('another-secret-another-secret').toString('base64')}` })), { ok: false, status: 401 });
    assert.deepEqual(check(handshakeHeaders({ seconds: now - 301 })), { ok: false, status: 401 });
    assert.deepEqual(check(handshakeHeaders({ seconds: now + 301 })), { ok: false, status: 401 });
    assert.deepEqual(check(handshakeHeaders({ agentId: 'agent_00000000-0000-4000-8000-0000000000ee' })), { ok: false, status: 403 });
    assert.deepEqual(check(handshakeHeaders({ sessionId: 'not-a-session' })), { ok: false, status: 400 });
    const { 'X-Webhook-Signature': _dropped, ...unsigned } = handshakeHeaders();
    assert.deepEqual(check(unsigned), { ok: false, status: 401 });
    assert.deepEqual(checkHandshake(lower(handshakeHeaders()), { secret: '', agentId: AGENT, nowSeconds: now }), { ok: false, status: 401 });
  });

  test('the mock accepts, and refuses a bad signature, a stale timestamp and a wrong agent with a plain body and no call', async () => {
    const mock = await startMock();
    cleanups.push(() => mock.close());
    const account = await prepareMockAccount(mock);
    const server = createServer();
    const agent = new FakeAgent();
    const voice = attachVoiceServer(server, { agent, config: { voiceAgentId: account.agentId, voiceSigningSecret: SECRET }, log: { info: () => undefined, warn: () => undefined } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      await voice.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${VOICE_PATH}`;

    for (const [tamper, status] of [[{ badSignature: true }, 401], [{ staleTimestamp: true }, 401], [{ wrongAgentId: true }, 403]] as const) {
      const result = await mock.dial({ url, secret: SECRET, from: ELENA.phone, tamper });
      assert.equal(result.status, status, JSON.stringify(tamper));
      assert.equal(result.handle, null);
      assert.equal(result.body, JSON.stringify({ error: 'Refused.' }), 'the body says nothing about why');
    }
    assert.equal(agent.sessions.length, 0, 'no call started');

    const accepted = await mock.dial({ url, secret: SECRET, from: ELENA.phone });
    assert.equal(accepted.status, 101);
    await agent.until(() => agent.sessions.length === 1);
    assert.deepEqual(agent.sessions[0]?.from, { kind: 'number', value: ELENA.phone });
    const sessionId = accepted.handle?.record.sessionId;
    await accepted.handle?.hangUp();
    await agent.until(() => agent.finished.length === 1);
    assert.deepEqual(agent.finished, ['caller_hung_up']);

    const replayed = await mock.dial({ url, secret: SECRET, from: ELENA.phone, ...(sessionId && { sessionId }) });
    assert.equal(replayed.status, 409, 'the same session cannot be used twice');
    assert.equal(agent.sessions.length, 1);
  });

  test('a replayed session is refused with 409, also by another server that shares the store, and a refused try does not burn the session', async () => {
    const store = await openStore(':memory:');
    cleanups.push(() => store.close());
    const first = await startBare({ store });
    const second = await startBare({ store });
    const sessionId = 'vs_00000000-0000-4000-8000-0000000000b2';

    const burned = await refusedWith(first.url, { ...handshakeHeaders({ sessionId }), 'X-Webhook-Signature': 'v1,AAAA' });
    assert.equal(burned.status, 401);

    const wire = await connectWire(first.url, handshakeHeaders({ sessionId }));
    wire.send(START({ session_id: sessionId }));
    await first.agent.until(() => first.agent.sessions.length === 1);

    assert.equal((await refusedWith(first.url, handshakeHeaders({ sessionId }))).status, 409);
    assert.equal((await refusedWith(second.url, handshakeHeaders({ sessionId }))).status, 409, 'the claim lives in the store');
    assert.equal(first.agent.sessions.length, 1);
    assert.equal(second.agent.sessions.length, 0);
    wire.ws.close();
  });

  test('a request without the headers, a wrong path or a closed server gets a plain refusal', async () => {
    const bare = await startBare();
    assert.equal((await refusedWith(bare.url, {})).status, 401);
    assert.equal((await refusedWith(bare.url.replace(VOICE_PATH, '/elsewhere'), handshakeHeaders())).status, 404);
    assert.equal(bare.agent.sessions.length, 0);
    await bare.voice.close();
    assert.equal(bare.voice.connections, 0);
  });

  test('a connection without the sent.voice.v1 subprotocol is refused with 400', async () => {
    const bare = await startBare();
    const ws = new WebSocket(bare.url, { headers: handshakeHeaders() });
    const status = await new Promise<number>((resolve) => {
      ws.once('error', () => undefined);
      ws.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    });
    assert.equal(status, 400);
  });
});

describe('the frames of one session', () => {
  test('answers a ping with a pong that carries the same ts', async () => {
    const bare = await startBare();
    const wire = await connectWire(bare.url);
    await synced(wire, 1792411215000);
  });

  test('hands the session to the agent with the caller party, and speaks what the agent says, in pieces when it is long', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    const session = bare.agent.sessions[0] as SessionLike;
    assert.equal(session.id, SESSION);
    assert.equal(session.callId, 'call_00000000-0000-4000-8000-0000000000a1');
    assert.deepEqual(session.from, { kind: 'number', value: ELENA.phone });

    session.say('Hello there.', { interruptible: false });
    assert.deepEqual(await wire.next('agent.say'), { type: 'agent.say', session_id: SESSION, text: 'Hello there.', interruptible: false });

    session.say('x'.repeat(9_000));
    const pieces = [await wire.next('agent.say'), await wire.next('agent.say'), await wire.next('agent.say')];
    assert.deepEqual(pieces.map((piece) => (piece.text as string).length), [4096, 4096, 808]);
    assert.deepEqual(pieces.map((piece) => piece.last), [false, false, undefined]);
  });

  test('passes what the caller says to the agent, with the correction flag, and ignores a frame for another session or before the start', async () => {
    const bare = await startBare();
    const wire = await connectWire(bare.url);
    wire.send({ type: 'user.said', session_id: SESSION, text: 'too early' });
    wire.send(START());
    await bare.agent.until(() => bare.agent.sessions.length === 1);
    wire.send({ type: 'user.said', session_id: 'vs_00000000-0000-4000-8000-0000000000ff', text: 'another call' });
    wire.send({ type: 'user.said', session_id: SESSION, text: 'my account is 1 2 3' });
    wire.send({ type: 'user.said', session_id: SESSION, text: 'my account is 1 2 3 4', correction: true });
    await bare.agent.until(() => bare.agent.heard.length === 2);
    assert.deepEqual(bare.agent.heard, [{ text: 'my account is 1 2 3' }, { text: 'my account is 1 2 3 4', correction: true }]);
  });

  test('refuses a second session.start on the connection and keeps the first call', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    wire.send(START({ call_id: 'call_00000000-0000-4000-8000-0000000000a2' }));
    await synced(wire);
    assert.equal(bare.agent.sessions.length, 1);
    assert.equal(bare.agent.sessions[0]?.callId, 'call_00000000-0000-4000-8000-0000000000a1');
    assert.deepEqual(bare.agent.finished, []);
    assert.match(bare.logs.join('\n'), /second session\.start/);
  });

  test('closes a connection whose session differs from the handshake, or that is not a text session, without starting a call', async () => {
    const mismatched = await startBare();
    const first = await connectWire(mismatched.url);
    first.send(START({ session_id: 'vs_00000000-0000-4000-8000-0000000000c3' }));
    assert.equal((await first.closed).code, 1008);
    assert.equal(mismatched.agent.sessions.length, 0);

    const audio = await startBare();
    const second = await connectWire(audio.url);
    second.send(START({ session_type: 'audio', audio: { stream: 1 } }));
    assert.equal((await second.closed).code, 1008);
    assert.equal(audio.agent.sessions.length, 0);
  });

  test('ignores binary data and frame types from a later protocol release', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    wire.ws.send(Buffer.from([0, 1, 2, 3]));
    wire.send({ type: 'future.event', session_id: SESSION, anything: true });
    wire.send({ type: 'connection.draining' });
    await synced(wire);
    assert.deepEqual(bare.agent.finished, []);
  });

  test('ends the session with the reason Sent gives and closes the socket with 1000', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    wire.send({ type: 'session.end', session_id: SESSION, reason: 'caller_hung_up', duration_ms: 1200 });
    assert.equal((await wire.closed).code, 1000);
    await bare.voice.idle();
    assert.deepEqual(bare.agent.finished, ['caller_hung_up']);
  });

  test('hands the session back as connection_lost when the socket drops mid call', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    wire.ws.terminate();
    await bare.voice.idle();
    assert.deepEqual(bare.agent.finished, ['connection_lost']);
  });

  test('closes with 1002 and ends the session on malformed json, an invalid frame and a frame that only an agent sends, and serves the next call', async () => {
    const cases: Array<[string, (wire: Wire) => void]> = [
      ['not json', (wire) => wire.ws.send('{"type": "user.said", ')],
      ['an invalid frame', (wire) => wire.send({ type: 'user.said', session_id: SESSION })],
      ['an agent frame', (wire) => wire.send({ type: 'agent.say', session_id: SESSION, text: 'hi' })],
      ['no type', (wire) => wire.send({ hello: 'world' })],
    ];
    for (const [label, poison] of cases) {
      const bare = await startBare();
      const wire = await startedCall(bare);
      poison(wire);
      assert.equal((await wire.closed).code, 1002, label);
      await bare.voice.idle();
      assert.deepEqual(bare.agent.finished, ['protocol_error'], label);

      const next = await connectWire(bare.url, handshakeHeaders({ sessionId: 'vs_00000000-0000-4000-8000-0000000000e1' }));
      await synced(next);
    }
  });

  test('closes with 1009 on a frame above the size cap, ends the session, and keeps serving', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    wire.send({ type: 'user.said', session_id: SESSION, text: 'a'.repeat(MAX_FRAME_BYTES + 1) });
    assert.equal((await wire.closed).code, 1009);
    await bare.voice.idle();
    assert.deepEqual(bare.agent.finished, ['connection_lost']);
    assert.deepEqual(bare.agent.heard, []);

    const next = await connectWire(bare.url, handshakeHeaders({ sessionId: 'vs_00000000-0000-4000-8000-0000000000f1' }));
    await synced(next);
  });

  test('closes a connection that never starts a session', async () => {
    const bare = await startBare({ handshakeTimeoutMs: 50 });
    const wire = await connectWire(bare.url);
    assert.equal((await wire.closed).code, 1008);
    assert.deepEqual(bare.agent.finished, []);
  });

  test('stopping the server closes an open call with 1001 and hands the session back', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    await bare.voice.close();
    assert.equal((await wire.closed).code, 1001);
    assert.deepEqual(bare.agent.finished, ['server_stopping']);
  });
});

describe('tools on a connection Sent opened', () => {
  test('a transfer is a tool.call with a call_ref, and the tool.result with that ref answers it', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    const session = bare.agent.sessions[0] as SessionLike;

    const transfer = session.transfer(SUPPORT);
    const call = await wire.next('tool.call');
    assert.equal(call.name, 'transfer');
    assert.deepEqual(call.arguments, { to: { kind: 'number', value: SUPPORT } });
    assert.equal(call.session_id, SESSION);
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: call.call_ref, ok: true });
    assert.deepEqual(await transfer, { ok: true });

    const refused = session.transfer(SUPPORT);
    const second = await wire.next('tool.call');
    assert.notEqual(second.call_ref, call.call_ref);
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: second.call_ref, ok: false, error: { code: 'failed', message: 'The transfer did not connect.' } });
    assert.deepEqual(await refused, { ok: false });
  });

  test('two tools in flight are matched to their own results, whatever order Sent answers in', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    const session = bare.agent.sessions[0] as SessionLike;
    const transfer = session.transfer(SUPPORT);
    const hangup = session.hangup();
    const first = await wire.next('tool.call');
    const second = await wire.next('tool.call');
    assert.deepEqual([first.name, second.name], ['transfer', 'hangup']);
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: second.call_ref, ok: true });
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: first.call_ref, ok: false });
    assert.deepEqual(await hangup, { ok: true });
    assert.deepEqual(await transfer, { ok: false });
  });

  test('a result with an unknown ref or for another session answers nothing', async () => {
    const bare = await startBare();
    const wire = await startedCall(bare);
    const session = bare.agent.sessions[0] as SessionLike;
    let answered = false;
    const transfer = session.transfer(SUPPORT).then((result) => {
      answered = true;
      return result;
    });
    const call = await wire.next('tool.call');
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: 'nope', ok: true });
    wire.send({ type: 'tool.result', session_id: 'vs_00000000-0000-4000-8000-0000000000ff', call_ref: call.call_ref, ok: true });
    await synced(wire);
    assert.equal(answered, false);
    wire.send({ type: 'tool.result', session_id: SESSION, call_ref: call.call_ref, ok: true });
    assert.deepEqual(await transfer, { ok: true });
  });

  test('a transfer that is still waiting when the session ends, or that Sent never answers, resolves as not connected', async () => {
    const bare = await startBare({ toolTimeoutMs: 50 });
    const wire = await startedCall(bare);
    const session = bare.agent.sessions[0] as SessionLike;
    assert.deepEqual(await session.transfer(SUPPORT), { ok: false }, 'no answer within the tool timeout');

    const waiting = session.hangup();
    await wire.next('tool.call');
    await wire.next('tool.call');
    wire.send({ type: 'session.end', session_id: SESSION, reason: 'caller_hung_up', duration_ms: 10 });
    assert.deepEqual(await waiting, { ok: false });
    assert.deepEqual(await session.transfer(SUPPORT), { ok: false }, 'a tool after the end is not sent');
  });
});

// ---------------------------------------------------------------------------------------------
// The real agent, services and a scripted model, over connect in and connect out

interface Stack<L extends LLM = LLM> {
  mock: MockSent;
  services: Services;
  llm: L;
  agent: MidCallAgent;
  voice: VoiceServer | null;
  url: string;
  /** Settles with the reason when the app has finished a session, whichever mode brought it. */
  finished(sessionId: string): Promise<string>;
  /** Plays a call over this stack's mode and waits until the app has finished it. */
  call(from: string | null, said: Parameters<MockSent['call']>[0]['said']): Promise<Awaited<ReturnType<MockSent['call']>>>;
}

async function startStack<L extends LLM>(mode: 'in' | 'out', llm: L): Promise<Stack<L>> {
  const mock = await startMock();
  cleanups.push(() => mock.close());
  const account = await prepareMockAccount(mock);
  const config = loadConfig(
    testEnv({ SENT_DM_API_KEY: mock.apiKey, SENT_VOICE_AGENT_ID: account.agentId, ...(mode === 'in' && { VOICE_MODE: 'serve', SENT_VOICE_SIGNING_SECRET: SECRET }) }),
  );
  const services = await createServices(config, {
    messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }),
    llm,
    store: await openStore(':memory:'),
    log: { info: () => undefined, warn: () => undefined },
    sleep: async () => undefined,
  });
  cleanups.push(() => services.close());
  const agent = createAgent(services, mode === 'out' ? { url: mock.wsUrl } : {});

  const ends = new Map<string, PromiseWithResolvers<string>>();
  const slot = (id: string) => {
    let entry = ends.get(id);
    if (!entry) {
      entry = Promise.withResolvers<string>();
      ends.set(id, entry);
    }
    return entry;
  };
  const finish = agent.finishSession.bind(agent);
  agent.finishSession = async (session, reason) => {
    await finish(session, reason);
    slot(session.id).resolve(reason);
  };

  let voice: VoiceServer | null = null;
  let url = '';
  if (mode === 'out') {
    const running = agent.run();
    running.catch(() => undefined);
    await mock.waitForAgent(account.agentId);
    cleanups.push(async () => {
      agent.stop();
      await running;
    });
  } else {
    const server = createServer();
    voice = attachVoiceServer(server, { agent, config, store: services.store, log: services.log });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${VOICE_PATH}`;
    const attached = voice;
    cleanups.push(async () => {
      await attached.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
  }

  return {
    mock,
    services,
    llm,
    agent,
    voice,
    url,
    finished: (id) => slot(id).promise,
    async call(from, said) {
      const record = await (mode === 'out' ? mock.call({ from, said }) : mock.callIn({ url, secret: SECRET, from, said }));
      await slot(record.sessionId).promise;
      return record;
    },
  };
}

const PARAM = 'code';
const details = (mobile = mobileOf(ELENA)) => [asDigits(ELENA.accountNumber), 'yes', asDigits(mobile), 'yes'];
const MATCHED = (): ScriptItem[] => [say('And the mobile number on the account?'), say('Thank you, I found your account. What do you need?')];
const MISMATCHED = (): ScriptItem[] => [say('And the mobile number on the account?'), say('I am sorry, those details do not match. Please tell me your 8 digit account number again.')];

const verifiedScript = (): ScriptItem[] => [
  ...MATCHED(),
  useTools('', ['send_verification_code']),
  say('I texted a code to the number ending in 11. Please read it to me.'),
  useTools('', ['send_link', { kind: 'bill' }]),
  say('The bill link is on its way to your phone.'),
];
const verifiedSaid = (stack: Stack) => [...details(), 'I need to look at my bill', () => asDigits(lastCodeTexted(stack.mock, ELENA.phone, PARAM) ?? '000000')];
const lockedScript = (): ScriptItem[] => [...MISMATCHED(), ...MISMATCHED(), say('And the mobile number on the account?')];
const lockedSaid = () => [...details('4155550999'), ...details('4155550999'), ...details('4155550999')];

/** What a call did, without the parts that differ by run: codes, tokens, ids and times. */
async function outcome(stack: Stack, record: Awaited<ReturnType<Stack['call']>>) {
  const call = await stack.services.store.getCall(record.callId);
  return {
    says: record.says,
    tools: record.tools.map((tool) => [tool.name, tool.ok]),
    transferredTo: record.transferredTo,
    texts: stack.mock.messages.map((message) => [message.template, message.to]),
    state: call?.state,
    transferred: call?.transferred,
    flaggedReason: call?.flaggedReason,
    caller: call?.callerMasked,
    events: call?.events.map((event) => event.kind),
    textStatuses: call?.texts.map((text) => [text.kind, text.linkKind, text.toMasked]),
  };
}

describe('a call over connect in', () => {
  test('a verified call texts the code and the link to the number on file, and has the same outcome as over connect out', async () => {
    const results = [];
    for (const mode of ['out', 'in'] as const) {
      const stack = await startStack(mode, new ScriptedLlm(verifiedScript()));
      const record = await stack.call(ELENA.phone, verifiedSaid(stack));
      assert.match(record.says[0] ?? '', /AI assistant/, `${mode}: the greeting says that the agent is an AI`);
      assert.equal(record.says.at(-1), 'The bill link is on its way to your phone.');
      assert.equal(record.ended?.reason, 'caller_hung_up');
      assert.deepEqual(stack.mock.messages.map((message) => message.template), ['verification_code', 'account_link']);
      assert.ok(stack.mock.messages.every((message) => message.to === ELENA.phone));
      assert.equal(stack.llm.calls.every((call) => !JSON.stringify(call.messages).includes(lastCodeTexted(stack.mock, ELENA.phone, PARAM) as string)), true, 'the model never saw the code');
      results.push(await outcome(stack, record));
    }
    assert.deepEqual(results[1], results[0]);
    assert.equal(results[1]?.state, 'verified');
    assert.deepEqual(results[1]?.events?.filter((kind) => ['code_sent', 'code_checked', 'link_sent', 'ended'].includes(kind)), ['code_sent', 'code_checked', 'link_sent', 'ended']);
  });

  test('three details that do not match transfer the call to the support line, and the app waits for the tool result', async () => {
    const results = [];
    for (const mode of ['out', 'in'] as const) {
      const stack = await startStack(mode, new ScriptedLlm(lockedScript()));
      const record = await stack.call(ELENA.phone, lockedSaid());
      assert.equal(record.transferredTo, SUPPORT);
      assert.equal(record.ended?.reason, 'transferred');
      assert.deepEqual(record.tools.map((tool) => [tool.name, tool.ok]), [['transfer', true]]);
      assert.equal(stack.mock.messages.length, 0, 'no text, not even a code');
      assert.match(record.says.at(-1) ?? '', /support line/);
      results.push(await outcome(stack, record));
    }
    assert.deepEqual(results[1], results[0]);
    assert.equal(results[1]?.transferred, true);
  });

  test('a transfer that does not connect is answered false, and the agent says goodbye and hangs up', async () => {
    const stack = await startStack('in', new ScriptedLlm(lockedScript()));
    const handle = await stack.mock.dial({ url: stack.url, secret: SECRET, from: ELENA.phone, transferConnects: false });
    assert.equal(handle.status, 101);
    const call = handle.handle;
    assert.ok(call);
    for (const line of lockedSaid()) if (!call.record.ended) await call.say(line);
    assert.deepEqual(call.record.tools.map((tool) => [tool.name, tool.ok]), [['transfer', false], ['hangup', true]]);
    assert.match(call.record.says.at(-1) ?? '', /could not reach the support line/);
    assert.equal(call.record.transferredTo, null);
    assert.equal(await stack.finished(call.record.sessionId), 'agent_hung_up');
    const row = await stack.services.store.getCall(call.record.callId);
    assert.equal(row?.transferred, false);
    assert.ok(row?.events.some((event) => event.kind === 'transfer_failed'));
  });

  test('a caller who hangs up in the middle ends the call in the store, and nothing is texted', async () => {
    const stack = await startStack('in', new ScriptedLlm([...MATCHED()]));
    const handle = await stack.mock.dial({ url: stack.url, secret: SECRET, from: ELENA.phone });
    const call = handle.handle;
    assert.ok(call);
    await call.say(asDigits(ELENA.accountNumber));
    await call.hangUp();
    assert.equal(await stack.finished(call.record.sessionId), 'caller_hung_up');
    await stack.voice?.idle();
    const row = await stack.services.store.getCall(call.record.callId);
    assert.ok(row?.endedAt, 'the call has an end');
    assert.equal(row?.endReason, 'caller_hung_up');
    assert.equal(stack.mock.messages.length, 0);
    assert.equal(stack.agent.activeCalls, 0, 'the conversation was released');
  });

  test('a connection that drops mid call ends the call in the store', async () => {
    const stack = await startStack('in', new ScriptedLlm([]));
    const handle = await stack.mock.dial({ url: stack.url, secret: SECRET, from: ELENA.phone });
    const call = handle.handle;
    assert.ok(call);
    stack.mock.closeConnections();
    assert.equal(await stack.finished(call.record.sessionId), 'connection_lost');
    const row = await stack.services.store.getCall(call.record.callId);
    assert.equal(row?.endReason, 'connection_lost');
    assert.equal(stack.agent.activeCalls, 0);
  });

  test('two calls at once each get their own session, customer record and text', async () => {
    const llm: LLM = { complete: async () => say('Noted.') };
    const stack = await startStack('in', llm);
    const [a, b] = await Promise.all([ELENA.phone, TOM.phone].map((from) => stack.mock.dial({ url: stack.url, secret: SECRET, from })));
    const first = a?.handle;
    const second = b?.handle;
    assert.ok(first && second);
    assert.equal(stack.voice?.connections, 2);
    assert.equal(stack.agent.activeCalls, 2);
    assert.match(first.opening.says[0] ?? '', /AI assistant/);
    assert.match(second.opening.says[0] ?? '', /AI assistant/);

    await Promise.all([first.say(asDigits(ELENA.accountNumber)), second.say(asDigits(TOM.accountNumber))]);
    await Promise.all([first.hangUp(), second.hangUp()]);
    await Promise.all([stack.finished(first.record.sessionId), stack.finished(second.record.sessionId)]);
    await stack.voice?.idle();

    const rows = await Promise.all([first, second].map((call) => stack.services.store.getCall(call.record.callId)));
    assert.deepEqual(rows.map((row) => row?.callerMasked), [maskPhone(ELENA.phone), maskPhone(TOM.phone)]);
    assert.notEqual(rows[0]?.sessionId, rows[1]?.sessionId);
    assert.ok(rows.every((row) => row?.endedAt));
    assert.equal(stack.agent.activeCalls, 0);
  });

  test('a malformed frame ends the call cleanly, and the next call is served', async () => {
    const stack = await startStack('in', new ScriptedLlm([]));
    const sessionId = 'vs_00000000-0000-4000-8000-0000000000a9';
    const wire = await connectWire(stack.url, handshakeHeaders({ sessionId, agentId: (stack.services.config.voiceAgentId) }));
    wire.send({ type: 'connection.ready', protocol_version: '1.0.0', heartbeat_interval_ms: 5000, max_sessions: 1 });
    wire.send(START({ session_id: sessionId, agent_id: stack.services.config.voiceAgentId }));
    const greeting = await wire.next('agent.say');
    assert.match(greeting.text as string, /AI assistant/);
    wire.ws.send('}{');
    assert.equal((await wire.closed).code, 1002);
    assert.equal(await stack.finished(sessionId), 'protocol_error');
    assert.equal(stack.agent.activeCalls, 0);

    const record = await stack.call(ELENA.phone, []);
    assert.match(record.says[0] ?? '', /AI assistant/);
  });
});

