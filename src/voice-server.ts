/**
 * The agent connection when Sent connects in (`VOICE_MODE=serve`).
 *
 * For each call, Sent opens one WebSocket to `/voice/ws` on this app, signs the handshake with the agent's signing
 * secret, sends `connection.ready` and `session.start`, and closes the socket after `session.end`. This file checks
 * the handshake before the upgrade, speaks the frames of one session, and hands the call to the same `MidCallAgent`
 * methods that the connect out mode uses, so both modes behave the same.
 */
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { decode, encode, FROM_AGENT, type Frame, FrameError, type KnownFrame, PROTOCOL_VERSION, type SessionStart, SUBPROTOCOL } from '@sentdm/voice-agents/frames';
import type { Party } from '@sentdm/voice-agents';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import type { MidCallAgent, SessionLike } from './agent';
import type { Config } from './config';
import { verifyWebhook } from './signature';
import type { Logger } from './store';

/** The path Sent connects to. The agent's `websocket_url` ends with it. */
export const VOICE_PATH = '/voice/ws';
/** The most bytes in one frame. The protocol allows 64 KB, and a larger frame closes the socket with 1009. */
export const MAX_FRAME_BYTES = 64 * 1024;
const MAX_SAY_CHARS = 4_096;
const SESSION_ID = /^vs_[A-Za-z0-9-]+$/;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const TOOL_TIMEOUT_MS = 30_000;
const SILENT_INTERVALS = 3;
const CLOSE_GRACE_MS = 2_000;

export interface ClaimStore {
  /** True the first time an id is claimed. */
  claimWebhookEvent(id: string, now: number): boolean | Promise<boolean>;
}

export interface VoiceServerDeps {
  agent: Pick<MidCallAgent, 'startSession' | 'hear' | 'finishSession'>;
  config: Pick<Config, 'voiceAgentId' | 'voiceSigningSecret'>;
  /** Remembers the sessions that were accepted, so that a captured handshake cannot be used twice. Without one, an in memory set is used. */
  store?: ClaimStore;
  log: Logger;
  /** Milliseconds since the epoch. Tests pass a fixed clock. */
  clock?: () => number;
  /** How long a connection may stay without `session.start`. */
  handshakeTimeoutMs?: number;
  /** How long a transfer or hangup may wait for Sent's answer. */
  toolTimeoutMs?: number;
}

export interface VoiceServer {
  /** The sockets open now. */
  readonly connections: number;
  /** Settles when no connection is open, after the session of each has been handed back to the agent. */
  idle(): Promise<void>;
  /** Stops accepting connections and closes the open ones with 1001. Sent then treats their calls as unreachable. */
  close(): Promise<void>;
}

export type HandshakeResult = { ok: true; sessionId: string } | { ok: false; status: 401 | 403 | 400 };

/**
 * Checks the headers Sent signs on the handshake: `X-Webhook-ID` is the agent id, `X-Webhook-Event-ID` the session id.
 * The signature covers `id.timestamp.` and an empty body. A bad or stale signature is 401, a valid one made for another
 * agent is 403. The replay check is separate, because it takes the session id for good.
 */
export function checkHandshake(headers: IncomingHttpHeaders, options: { secret: string; agentId: string; nowSeconds: number }): HandshakeResult {
  const read = (name: string) => (typeof headers[name] === 'string' ? (headers[name] as string) : '');
  const id = read('x-webhook-id');
  const eventId = read('x-webhook-event-id');
  const timestamp = read('x-webhook-timestamp');
  const signature = read('x-webhook-signature');
  if (!id || !eventId || !timestamp || !signature) return { ok: false, status: 401 };
  if (!verifyWebhook(Buffer.alloc(0), { id, timestamp, signature }, options.secret, options.nowSeconds)) return { ok: false, status: 401 };
  if (id !== options.agentId) return { ok: false, status: 403 };
  if (!SESSION_ID.test(eventId)) return { ok: false, status: 400 };
  return { ok: true, sessionId: eventId };
}

const REASONS: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error', 503: 'Service Unavailable' };

/** Narrows a decoded frame to one known type. */
function isFrame<T extends KnownFrame['type']>(frame: Frame, type: T): frame is Extract<KnownFrame, { type: T }> {
  return frame.type === type;
}

/** Answers before the upgrade with a plain JSON body that says nothing about why. */
function refuse(socket: Duplex, status: number): void {
  const body = JSON.stringify({ error: 'Refused.' });
  socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Refused'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

interface PendingTool {
  resolve: (result: { ok: boolean }) => void;
  timer: NodeJS.Timeout;
}

class VoiceConnection {
  private live: { id: string; callId: string; like: SessionLike } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private finished = false;
  private closing = false;
  /** Sent has ended the session and the socket is about to close. */
  private ending = false;
  private readonly pending = new Map<string, PendingTool>();
  private toolCounter = 0;
  private handshakeTimer: NodeJS.Timeout | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;
  private silenceMs = 0;

  constructor(
    private readonly ws: WebSocket,
    private readonly claimedSession: string,
    private readonly deps: VoiceServerDeps,
    private readonly onClosed: (connection: VoiceConnection) => void,
  ) {
    this.handshakeTimer = setTimeout(() => this.fail(1008, 'no session started'), deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('error', () => this.deps.log.warn('A voice socket error closed the connection.'));
    ws.on('close', () => this.onClose());
  }

  private send(frame: Parameters<typeof encode>[0]): boolean {
    if (this.ws.readyState !== this.ws.OPEN) return false;
    this.ws.send(JSON.stringify(encode(frame)));
    return true;
  }

  private enqueue(work: () => Promise<void> | void): void {
    this.queue = this.queue.then(work).catch(() => this.deps.log.warn('A voice session handler failed. The call goes on.'));
  }

  private watch(): void {
    if (this.silenceMs === 0) return;
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.deps.log.warn('A voice connection was silent for three heartbeat intervals and was closed.');
      this.ws.terminate();
    }, this.silenceMs);
  }

  /** Ends the session for the app and closes the socket with a code that is not 1000, so Sent treats the call as unreachable. */
  private fail(code: number, reason: string): void {
    if (this.closing) return;
    this.deps.log.warn(`A voice connection was closed (${reason}).`);
    this.endSession('protocol_error');
    this.closeSocket(code, reason);
  }

  private closeSocket(code: number, reason: string): void {
    if (this.closing) return;
    this.closing = true;
    this.ws.close(code, reason);
    const force = setTimeout(() => this.ws.terminate(), CLOSE_GRACE_MS);
    force.unref();
    this.ws.once('close', () => clearTimeout(force));
  }

  /** Close with 1001 for a server that is stopping. */
  shutdown(): void {
    this.endSession('server_stopping');
    this.closeSocket(1001, 'server stopping');
  }

  private endSession(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    for (const [ref, tool] of this.pending) {
      clearTimeout(tool.timer);
      tool.resolve({ ok: false });
      this.pending.delete(ref);
    }
    const live = this.live;
    if (live) this.enqueue(() => this.deps.agent.finishSession(live.like, reason));
  }

  private onClose(): void {
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.silenceTimer);
    this.endSession('connection_lost');
    this.closing = true;
    this.queue.finally(() => this.onClosed(this));
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (isBinary || this.closing || this.ending) return;
    this.watch();
    let frame: Frame;
    try {
      frame = decode(JSON.parse(data.toString()));
    } catch (err) {
      if (!(err instanceof FrameError || err instanceof SyntaxError)) throw err;
      this.fail(1002, 'malformed frame');
      return;
    }
    if (FROM_AGENT.has(frame.type)) {
      this.fail(1002, 'a frame that only an agent sends');
      return;
    }

    if (isFrame(frame, 'connection.ready')) {
      this.silenceMs = SILENT_INTERVALS * frame.heartbeat_interval_ms;
      this.watch();
    } else if (isFrame(frame, 'ping')) {
      this.send({ type: 'pong', ts: frame.ts });
    } else if (isFrame(frame, 'session.start')) {
      this.onStart(frame);
    } else if (isFrame(frame, 'user.said')) {
      const live = this.live;
      if (live && frame.session_id === live.id && !this.finished) {
        const said = { text: frame.text, ...(frame.correction !== undefined && { correction: frame.correction }) };
        this.enqueue(() => this.deps.agent.hear(live.like, said));
      }
    } else if (isFrame(frame, 'tool.result')) {
      const tool = this.pending.get(frame.call_ref);
      if (tool && frame.session_id === this.live?.id) {
        clearTimeout(tool.timer);
        this.pending.delete(frame.call_ref);
        tool.resolve({ ok: frame.ok });
      }
    } else if (isFrame(frame, 'session.end')) {
      if (this.live && frame.session_id === this.live.id && !this.ending) {
        this.ending = true;
        const reason = frame.reason;
        // Sent ends the session right after the tool.result of a transfer. The check yields once, so that the call
        // logic reads the result first and records the transfer before the end, as it does on a connection the agent opened.
        setImmediate(() => {
          this.endSession(reason);
          this.closing = true;
          this.queue.finally(() => this.ws.close(1000));
        });
      }
    } else if (isFrame(frame, 'error')) {
      this.deps.log.warn(`Sent refused a voice frame (${frame.error.code}).`);
    }
    // connection.draining, session.resumed and frame types from a later protocol release need nothing from a connection that carries one call.
  }

  private onStart(start: SessionStart): void {
    if (this.live) {
      this.deps.log.warn('A second session.start on one voice connection was ignored.');
      return;
    }
    if (start.session_type !== 'text') {
      this.fail(1008, 'only text sessions are served');
      return;
    }
    if (start.session_id !== this.claimedSession) {
      this.fail(1008, 'the session differs from the handshake');
      return;
    }
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
    const live = { id: start.session_id, callId: start.call_id, like: this.sessionLike(start) };
    this.live = live;
    this.enqueue(() => this.deps.agent.startSession(live.like));
  }

  private sessionLike(start: { session_id: string; call_id: string; from: Party }): SessionLike {
    const call = (name: string, args: Record<string, unknown>): Promise<{ ok: boolean }> => {
      if (this.finished) return Promise.resolve({ ok: false });
      const ref = `t${++this.toolCounter}`;
      const answer = Promise.withResolvers<{ ok: boolean }>();
      const timer = setTimeout(() => {
        this.pending.delete(ref);
        answer.resolve({ ok: false });
      }, this.deps.toolTimeoutMs ?? TOOL_TIMEOUT_MS);
      timer.unref();
      this.pending.set(ref, { resolve: answer.resolve, timer });
      if (!this.send({ type: 'tool.call', session_id: start.session_id, call_ref: ref, name, arguments: args })) {
        clearTimeout(timer);
        this.pending.delete(ref);
        answer.resolve({ ok: false });
      }
      return answer.promise;
    };
    return {
      id: start.session_id,
      callId: start.call_id,
      from: start.from,
      say: (text, options = {}) => {
        if (this.finished) return;
        for (let at = 0; at < text.length; at += MAX_SAY_CHARS) {
          const piece = text.slice(at, at + MAX_SAY_CHARS);
          const last = at + MAX_SAY_CHARS >= text.length && options.last !== false;
          this.send({ type: 'agent.say', session_id: start.session_id, text: piece, ...(options.interruptible !== undefined && { interruptible: options.interruptible }), ...(!last && { last: false }) });
        }
      },
      transfer: (to) => call('transfer', { to: { kind: 'number', value: to } }),
      hangup: () => call('hangup', {}),
    };
  }
}

/**
 * Serves `GET /voice/ws` on an HTTP server. The handshake is checked before the upgrade: a request that fails is
 * answered with a plain status and no detail. One socket carries one call.
 */
export function attachVoiceServer(server: Server, deps: VoiceServerDeps): VoiceServer {
  const clock = deps.clock ?? Date.now;
  const claimed = new Set<string>();
  const claim = async (id: string): Promise<boolean> => {
    if (deps.store) return deps.store.claimWebhookEvent(`voice:${id}`, clock());
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });
  const open = new Set<VoiceConnection>();
  const idleWaiters: Array<() => void> = [];
  let stopped = false;

  const onUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    socket.on('error', () => socket.destroy());
    if (stopped) return refuse(socket, 503);
    if (new URL(req.url ?? '/', 'http://voice').pathname !== VOICE_PATH) return refuse(socket, 404);
    const checked = checkHandshake(req.headers, { secret: deps.config.voiceSigningSecret, agentId: deps.config.voiceAgentId, nowSeconds: clock() / 1000 });
    if (!checked.ok) return refuse(socket, checked.status);
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((name) => name.trim());
    if (!offered.includes(SUBPROTOCOL)) return refuse(socket, 400);
    if (!(await claim(checked.sessionId))) return refuse(socket, 409);
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const connection = new VoiceConnection(ws, checked.sessionId, deps, (done) => {
        open.delete(done);
        if (open.size === 0) for (const wake of idleWaiters.splice(0)) wake();
      });
      open.add(connection);
    });
  };

  const listener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    onUpgrade(req, socket, head).catch(() => {
      deps.log.warn('A voice handshake failed with an unexpected error.');
      if (!socket.destroyed) refuse(socket, 500);
    });
  };
  server.on('upgrade', listener);

  return {
    get connections() {
      return open.size;
    },
    idle() {
      if (open.size === 0) return Promise.resolve();
      const waiting = Promise.withResolvers<void>();
      idleWaiters.push(waiting.resolve);
      return waiting.promise;
    },
    async close() {
      stopped = true;
      server.off('upgrade', listener);
      for (const connection of open) connection.shutdown();
      const timer = Promise.withResolvers<void>();
      const handle = setTimeout(timer.resolve, CLOSE_GRACE_MS + 500);
      await Promise.race([this.idle(), timer.promise]);
      clearTimeout(handle);
      sockets.close();
    },
  };
}

/** The protocol version this server speaks, for the log. */
export const VOICE_PROTOCOL_VERSION = PROTOCOL_VERSION;
