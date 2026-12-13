/**
 * A local stand in for Sent. Tests and the demo use it instead of the real service.
 *
 * One HTTP server answers the REST calls the messenger and the CLI make (messages with idempotency
 * keys, templates, voice agents, numbers, call tokens, webhooks, the account) and accepts the
 * WebSocket connection of a voice agent. `@sentdm/voice-agents` reaches it through its `url` option:
 * `new MyAgent({ apiKey, agentId, url: mock.wsUrl })`.
 *
 * The mock plays Sent's side of text sessions: it starts a session, sends what the caller says,
 * collects what the agent says and does, answers tool calls and ends the session. Nothing here is a
 * real number, key or account.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { decode, encode, FROM_AGENT, FROM_SENT, FrameError, PROTOCOL_VERSION, SUBPROTOCOL } from '@sentdm/voice-agents/frames';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { signBody, signedHeaders } from './sign';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const E164 = /^\+[1-9]\d{7,14}$/;
const TOOLS = ['transfer', 'hangup', 'send_dtmf', 'hold'];
const CONNECT_PATH = '/v1/agents/connect';

/** A clock that moves only when a test says so. Pass `clock.now` as the `clock` option. */
export class ManualClock {
  private current: number;

  constructor(start = Date.parse('2026-12-10T12:00:00Z')) {
    this.current = start;
  }

  readonly now = (): number => this.current;

  advance(ms: number): void {
    this.current += ms;
  }
}

// ---------------------------------------------------------------------------------------------
// Public types

export interface MockSentOptions {
  /** The only API key the mock accepts. */
  apiKey?: string;
  accountName?: string;
  port?: number;
  clock?: () => number;
  /** How long after creation a message reads as `sent` and as `delivered`, on `clock`. */
  delivery?: { sentAfterMs?: number; deliveredAfterMs?: number };
  /** Heartbeat of the WebSocket, at least 1000. */
  heartbeatMs?: number;
  /** What review does to a template that was submitted. The default leaves it `PENDING`. */
  review?: (template: MockTemplate) => 'PENDING' | 'APPROVED' | 'REJECTED';
  /** Mimics the real account: submitting an AUTHENTICATION template answers `400 VALIDATION_001` with no detail. */
  refuseAuthenticationReview?: boolean;
  /** Mimics Sent deriving a template's display name from its content, so the name is set by a later update. */
  ignoreTemplateNameOnCreate?: boolean;
}

export interface MockMessage {
  id: string;
  to: string;
  template: string;
  parameters: Record<string, string>;
  /** The text as the recipient would read it. */
  body: string;
  createdAt: number;
  idempotencyKey: string | null;
  forced: { status: string; reasonCode: string | null; reason: string | null } | null;
}

export interface MockTemplate {
  id: string;
  name: string;
  category: string;
  language: string;
  status: string;
  definition: Json;
  createdAt: number;
}

export interface MockWebhook {
  id: string;
  display_name: string;
  endpoint_url: string;
  event_types: string[];
  is_active: boolean;
  signing_secret: string;
}

export interface MockToken {
  token: string;
  identity: string;
  number: string | null;
  expiresAt: number;
}

export interface MockRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  status: number;
}

/** Makes a route fail. A fault applies to the next `times` requests that match. */
export interface Fault {
  method?: string;
  /** A path such as `/v3/messages`, or a pattern. */
  path: string | RegExp;
  times?: number;
  /**
   * `status` answers with an error. `delay` handles the request and answers late, so that a client
   * with a short timeout gives up after Sent acted. `drop` handles the request and cuts the connection.
   */
  kind: 'status' | 'delay' | 'drop';
  status?: number;
  code?: string;
  message?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  /** For `status`: handle the request first, then answer with the error. */
  afterEffect?: boolean;
}

export interface ToolRecord {
  callRef: string;
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  error: { code: string; message: string } | null;
}

export interface CallRecord {
  sessionId: string;
  callId: string;
  agentId: string;
  /** The caller's number, or null for a caller who withheld it. */
  from: string | null;
  to: string;
  transcript: Array<{ who: 'caller' | 'agent'; text: string }>;
  /** What the agent said, one entry for each complete utterance. */
  says: string[];
  tools: ToolRecord[];
  /** Every frame of the session, in order. */
  frames: Array<{ from: 'sent' | 'agent'; frame: Json }>;
  ended: { reason: string; durationMs: number } | null;
  transferredTo: string | null;
  agentHungUp: boolean;
}

export interface CallTurn {
  says: string[];
  tools: ToolRecord[];
  ended: boolean;
  /** True when the agent did not answer within the turn timeout. */
  timedOut: boolean;
}

export interface StartCallOptions {
  /** The caller's number, or null for a withheld number. */
  from: string | null;
  /** The number that was called. Defaults to a number bound to the agent. */
  to?: string;
  agentId?: string;
  /** Whether a transfer reaches the target. Default true. */
  transferConnects?: boolean;
  /** How long the agent must stay quiet after an answer before the turn counts as over. Default 60. */
  settleMs?: number;
  /** How long to wait for the agent to answer. Default 3000. */
  turnTimeoutMs?: number;
  /** How long to wait for the agent to speak first. Default 400. */
  openingTimeoutMs?: number;
  /** How long to wait for the agent to connect. Default 3000. */
  connectTimeoutMs?: number;
}

export interface TurnOptions {
  settleMs?: number;
  timeoutMs?: number;
  /** The utterance is a new transcript of the caller's previous words, sent with `correction: true`. */
  correction?: boolean;
}

export interface CallHandle {
  readonly record: CallRecord;
  /** What the agent did before the caller spoke. */
  readonly opening: CallTurn;
  /** The caller says something and the answer is what the agent said and did in reply. */
  say(utterance: string, options?: TurnOptions): Promise<CallTurn>;
  /** The caller hangs up. */
  hangUp(): Promise<void>;
  waitForEnd(timeoutMs?: number): Promise<void>;
}

export interface ScriptedCall extends StartCallOptions {
  /** What the caller says, in order. A function reads the call so far, for example to read a code from a text. */
  said: Array<string | ((record: CallRecord, turns: CallTurn[]) => string | null | undefined)>;
  /** The caller hangs up after the last line when the call is still live. Default true. */
  hangUp?: boolean;
}

export interface WebhookDelivery {
  url: string;
  /** 0 when the endpoint could not be reached. */
  status: number;
}

export interface MockSent {
  /** The base address of the REST API, for `SENT_BASE_URL`. */
  restUrl: string;
  /** The address of the agent connection, for the `url` option of `Agent`. */
  wsUrl: string;
  apiKey: string;
  clock: () => number;
  messages: MockMessage[];
  templates: MockTemplate[];
  agents: Json[];
  numbers: Json[];
  webhooks: MockWebhook[];
  tokens: MockToken[];
  /** Every REST request, in order. */
  requests: MockRequest[];
  /** Every call the mock has started. */
  calls: CallRecord[];
  /** Numbers that have opted out: a send to one is refused with BUSINESS_004. */
  optedOut: Set<string>;
  /** True by default: a bound number reads as `agent` after the call that bound it. Set false to keep it `agent_pending`. */
  bindsSettle: boolean;
  /** Makes the next matching requests fail. */
  fail(fault: Fault): void;
  addAgent(body: Json): Json;
  /** Turns calls on for a number the account holds, optionally bound to an agent. */
  addNumber(number: string, agentId?: string): Json;
  /** A number the account holds that has not had calls turned on. */
  addOwnedNumber(number: string): void;
  addTemplate(name: string, status?: string, category?: string): MockTemplate;
  setTemplateStatus(nameOrId: string, status: string): void;
  setMessageStatus(messageId: string, status: string, why?: { reasonCode?: string; reason?: string }): void;
  /** Posts a signed webhook event to the registered endpoints, or to `options.url`. */
  deliverWebhook(event: { field: string; event: string; payload: Json }, options?: { url?: string; secret?: string }): Promise<WebhookDelivery[]>;
  /** Posts the `message.<status>` event of a message, as Sent does when its status changes. */
  deliverMessageEvent(messageId: string, options?: { url?: string; secret?: string }): Promise<WebhookDelivery[]>;
  waitForAgent(agentId?: string, timeoutMs?: number): Promise<void>;
  startCall(options: StartCallOptions): Promise<CallHandle>;
  call(script: ScriptedCall): Promise<CallRecord>;
  /** Sent connects in: the mock dials the app with a signed handshake and answers with the status, or with the live call. */
  dial(options: DialOptions): Promise<DialResult>;
  /** Plays a scripted call over a connection that the mock opens to the app. Throws when the app refuses the handshake. */
  callIn(script: DialScript): Promise<CallRecord>;
  /** Drops every agent connection without a close frame. A session on it then ends as `agent_unreachable`. */
  closeConnections(): void;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Internals

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface Context {
  params: Record<string, string>;
  query: Record<string, string>;
  body: Json;
}

type Handler = (ctx: Context) => Reply | Promise<Reply>;

interface Route {
  method: string;
  pattern: string[];
  handler: Handler;
}

/** What a scripted call plays when Sent connects in. */
export interface DialOptions extends StartCallOptions {
  /** The address of the app, for example `ws://127.0.0.1:8080/voice/ws`. */
  url: string;
  /** The agent's signing secret, which signs the handshake. */
  secret: string;
  /** Forces the session id, to play a replayed handshake. */
  sessionId?: string;
  /** Breaks one part of the handshake. */
  tamper?: { badSignature?: boolean; staleTimestamp?: boolean; wrongAgentId?: boolean };
}

export interface DialScript extends DialOptions {
  said: ScriptedCall['said'];
  hangUp?: boolean;
}

export type DialResult = { status: 101; handle: CallHandle; body: string } | { status: number; handle: null; body: string };

interface AgentConnection {
  ws: WebSocket;
  agentId: string;
  /** True when the mock opened the socket to the app. Such a connection carries one call and is never used by `startCall`. */
  dialed?: boolean;
  heartbeat: NodeJS.Timeout;
  sessions: Set<string>;
}

interface LiveSession {
  record: CallRecord;
  connection: AgentConnection;
  agent: Json;
  pieces: string[];
  refs: Set<string>;
  startedAt: number;
  transferConnects: boolean;
  waiters: Array<() => void>;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const mask = (number: string) => `${number.slice(0, 5)}***${number.slice(-4)}`;

function ok(data: unknown, status = 200): Reply {
  return { status, body: { success: true, data, error: null, meta: { request_id: 'req_mock', version: 'v3' } } };
}

function refuse(status: number, code: string, message: string, details?: Record<string, string[]>): Reply {
  return { status, body: { success: false, data: null, error: { code, message, ...(details && { details }) }, meta: { request_id: 'req_mock', version: 'v3' } } };
}

function paged(items: unknown[], key: string, query: Record<string, string>): Reply {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  const size = Math.min(100, Math.max(1, Number(query.page_size ?? 20) || 20));
  const slice = items.slice((page - 1) * size, page * size);
  return ok({ [key]: slice, pagination: { page, page_size: size, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / size)), has_more: page * size < items.length } });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

const VOICES = [
  { name: 'emma', language: 'en-US', description: 'US English, female.', default: true },
  { name: 'joanna', language: 'en-US', description: 'US English, female.', default: false },
];

/** Renders the template body for one channel with the values of its variables. Returns null when a value is missing. */
function render(template: MockTemplate, parameters: Record<string, string>): { body: string } | { missing: string } {
  const body = isObject(template.definition.body) ? template.definition.body : {};
  const content = [body.sms, body.multiChannel].find(isObject);
  const pattern = text(content?.template) ?? '';
  const variables = Array.isArray(content?.variables) ? content.variables.filter(isObject) : [];
  let missing = '';
  const rendered = pattern.replace(/\{\{(\d+):(?:variable|link|media)\}\}/g, (_whole, index: string) => {
    const variable = variables.find((candidate) => String(candidate.id) === index);
    const name = text(variable?.name) ?? index;
    const value = parameters[name];
    if (value === undefined) missing ||= name;
    return value ?? '';
  });
  return missing ? { missing } : { body: rendered };
}

function templateErrors(category: string, definition: unknown, authenticationConfigOk = true): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  if (!isObject(definition) || !isObject(definition.body)) return { definition: ['definition.body is required'] };
  const body = definition.body;
  const shared = isObject(body.multiChannel);
  const pair = isObject(body.sms) && isObject(body.whatsapp);
  if ((shared && (body.sms || body.whatsapp)) || (!shared && !pair)) {
    errors.body = ['Body must have either multiChannel OR both sms and whatsapp channels (not both strategies). An rcs or mms body may accompany either, but cannot stand on its own.'];
  }
  for (const [channel, content] of Object.entries(body)) {
    if (!isObject(content) || typeof content.template !== 'string') continue;
    for (const placeholder of content.template.matchAll(/\{\{\d+:([a-z]+)\}\}/g)) {
      if (!['variable', 'link', 'media'].includes(placeholder[1] ?? '')) {
        errors[`body.${channel}`] = ["template contains a placeholder with an unsupported type. Placeholders must use 'variable', 'link', or 'media'."];
      }
    }
    if (category === 'AUTHENTICATION') {
      const variables = Array.isArray(content.variables) ? content.variables : [];
      if (variables.length !== 1) errors[`body.${channel}`] = ['An AUTHENTICATION body must declare exactly one text variable (the code).'];
      else if (/https?:\/\//.test(content.template)) errors[`body.${channel}`] = ['An AUTHENTICATION body must not contain links.'];
    }
  }
  if (!authenticationConfigOk) errors.authenticationConfig = ['codeExpirationMinutes must be between 1 and 90.'];
  return errors;
}

// ---------------------------------------------------------------------------------------------
// The server

class MockSentServer implements MockSent {
  restUrl = '';
  wsUrl = '';
  readonly apiKey: string;
  readonly clock: () => number;
  readonly messages: MockMessage[] = [];
  readonly templates: MockTemplate[] = [];
  readonly agents: Json[] = [];
  readonly numbers: Json[] = [];
  readonly webhooks: MockWebhook[] = [];
  readonly tokens: MockToken[] = [];
  readonly requests: MockRequest[] = [];
  readonly calls: CallRecord[] = [];
  readonly optedOut = new Set<string>();

  private readonly options: MockSentOptions;
  private readonly server: Server;
  private readonly sockets: WebSocketServer;
  private readonly routes: Route[] = [];
  private readonly faults: Array<Fault & { remaining: number }> = [];
  private readonly idempotent = new Map<string, { fingerprint: string; reply: Reply | null }>();
  private readonly secrets = new Map<string, string>();
  private readonly owned = new Set<string>();
  bindsSettle = true;
  private readonly connections: AgentConnection[] = [];
  private readonly live = new Map<string, LiveSession>();
  private readonly finished = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly connectionWaiters: Array<() => void> = [];
  private counter = 0;
  private closed: Promise<void> | undefined;

  constructor(options: MockSentOptions) {
    this.options = options;
    this.apiKey = options.apiKey ?? 'sk_mock_0000000000';
    this.clock = options.clock ?? Date.now;
    this.server = createServer((req, res) => {
      this.handleHttp(req, res).catch((err: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify(refuse(500, 'MOCK_BUG', err instanceof Error ? err.message : String(err)).body));
      });
    });
    this.sockets = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.defineRoutes();
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port ?? 0, '127.0.0.1', resolve);
    });
    const { port } = this.server.address() as AddressInfo;
    this.restUrl = `http://127.0.0.1:${port}`;
    this.wsUrl = `ws://127.0.0.1:${port}${CONNECT_PATH}`;
  }

  private next(): number {
    return ++this.counter;
  }

  private iso(): string {
    return new Date(this.clock()).toISOString();
  }

  // ----- test helpers

  fail(fault: Fault): void {
    this.faults.push({ ...fault, remaining: fault.times ?? 1 });
  }

  addAgent(body: Json): Json {
    const built = this.buildAgent(null, body, 'create');
    if ('errors' in built) throw new Error(`The mock agent is invalid: ${JSON.stringify(built.errors)}`);
    this.agents.push(built.agent);
    return built.agent;
  }

  addNumber(number: string, agentId?: string): Json {
    this.owned.add(number);
    const record: Json = { number, status: 'ACTIVE', agent_id: agentId ?? null, callback_url: null, default_for_app_calls: false, created_at: this.iso(), updated_at: this.iso() };
    this.numbers.push(record);
    return record;
  }

  addOwnedNumber(number: string): void {
    this.owned.add(number);
  }

  addTemplate(name: string, status = 'APPROVED', category = 'UTILITY'): MockTemplate {
    const template: MockTemplate = {
      id: uuid(this.next()),
      name,
      category,
      language: 'en_US',
      status,
      definition: { body: { multiChannel: { type: 'text', template: 'Hello {{0:variable}}.', variables: [{ id: 0, name: 'name', type: 'variable', props: { variableType: 'text', sample: 'Dana' } }] } } },
      createdAt: this.clock(),
    };
    this.templates.push(template);
    return template;
  }

  setTemplateStatus(nameOrId: string, status: string): void {
    const found = this.templates.filter((template) => template.name === nameOrId || template.id === nameOrId);
    if (found.length === 0) throw new Error(`The mock has no template ${nameOrId}`);
    for (const template of found) template.status = status;
  }

  setMessageStatus(messageId: string, status: string, why: { reasonCode?: string; reason?: string } = {}): void {
    const message = this.messages.find((candidate) => candidate.id === messageId);
    if (!message) throw new Error(`The mock has no message ${messageId}`);
    message.forced = { status: status.toUpperCase(), reasonCode: why.reasonCode ?? null, reason: why.reason ?? null };
  }

  // ----- webhooks out

  async deliverWebhook(event: { field: string; event: string; payload: Json }, options: { url?: string; secret?: string } = {}): Promise<WebhookDelivery[]> {
    const targets = options.url
      ? [{ url: options.url, secret: options.secret ?? this.webhooks[0]?.signing_secret ?? '' }]
      : this.webhooks
          .filter((hook) => hook.is_active && hook.event_types.some((type) => type === event.field || type === event.event))
          .map((hook) => ({ url: hook.endpoint_url, secret: hook.signing_secret }));
    const raw = JSON.stringify({ field: event.field, event: event.event, timestamp: this.iso(), payload: event.payload });
    const deliveries: WebhookDelivery[] = [];
    for (const target of targets) {
      try {
        const response = await fetch(target.url, { method: 'POST', headers: signedHeaders(target.secret, raw, Math.floor(this.clock() / 1000)), body: raw });
        deliveries.push({ url: target.url, status: response.status });
      } catch {
        deliveries.push({ url: target.url, status: 0 });
      }
    }
    return deliveries;
  }

  async deliverMessageEvent(messageId: string, options: { url?: string; secret?: string } = {}): Promise<WebhookDelivery[]> {
    const message = this.messages.find((candidate) => candidate.id === messageId);
    if (!message) throw new Error(`The mock has no message ${messageId}`);
    const status = this.statusOf(message);
    const template = this.templates.find((candidate) => candidate.name === message.template);
    return this.deliverWebhook(
      {
        field: 'message',
        event: `message.${status.toLowerCase()}`,
        payload: {
          updated_at: this.iso(),
          account_id: 'acct_mock_1',
          message_id: message.id,
          template_id: template?.id ?? null,
          template_name: message.template,
          outbound_number: '+14155550100',
          message_status: status,
          channel: 'sms',
          body: message.body,
          ...(message.forced?.reasonCode && { reason_code: message.forced.reasonCode, reason: message.forced.reason }),
        },
      },
      options,
    );
  }

  // ----- HTTP

  private statusOf(message: MockMessage): string {
    if (message.forced) return message.forced.status;
    const age = this.clock() - message.createdAt;
    const { sentAfterMs = 300, deliveredAfterMs = 1_200 } = this.options.delivery ?? {};
    return age >= deliveredAfterMs ? 'DELIVERED' : age >= sentAfterMs ? 'SENT' : 'QUEUED';
  }

  private takeFault(method: string, path: string): Fault | undefined {
    const fault = this.faults.find((candidate) => candidate.remaining > 0 && (!candidate.method || candidate.method === method) && (typeof candidate.path === 'string' ? candidate.path === path : candidate.path.test(path)));
    if (fault) fault.remaining--;
    return fault;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://mock');
    const raw = await readBody(req);
    const query = Object.fromEntries(url.searchParams);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name] = name === 'x-api-key' || name === 'authorization' ? '[redacted]' : value;
    }
    let body: unknown;
    let malformed = false;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        malformed = true;
      }
    }
    const entry: MockRequest = { method, path: url.pathname, query, headers, body, status: 0 };
    this.requests.push(entry);

    const supplied = text(req.headers['x-api-key']) ?? text(req.headers.authorization)?.replace(/^Bearer\s+/i, '');
    const fault = this.takeFault(method, url.pathname);
    let reply: Reply;
    if (supplied !== this.apiKey) {
      reply = refuse(401, 'AUTH_002', 'Invalid or missing API key');
    } else if (malformed) {
      reply = refuse(400, 'VALIDATION_001', 'Request body is not valid JSON');
    } else if (fault?.kind === 'status' && !fault.afterEffect) {
      reply = this.faultReply(fault);
    } else {
      reply = await this.dispatch(method, url.pathname, query, body, raw, text(req.headers['idempotency-key']));
      if (fault?.kind === 'status') reply = this.faultReply(fault);
    }
    entry.status = reply.status;

    if (fault?.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (fault?.kind === 'delay') await new Promise<void>((resolve) => this.later(resolve, fault.delayMs ?? 1_000));
    if (res.destroyed || req.socket.destroyed) return;
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.status === 204 ? undefined : JSON.stringify(reply.body));
  }

  private later(action: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      action();
    }, ms);
    this.timers.add(timer);
  }

  private faultReply(fault: Fault): Reply {
    const status = fault.status ?? 503;
    const reply = refuse(status, fault.code ?? (status === 429 ? 'BUSINESS_002' : status >= 500 ? 'INTERNAL_001' : 'VALIDATION_001'), fault.message ?? 'The mock was told to fail this request');
    return fault.headers ? { ...reply, headers: fault.headers } : reply;
  }

  private async dispatch(method: string, path: string, query: Record<string, string>, body: unknown, raw: string, key: string | undefined): Promise<Reply> {
    const segments = path.split('/').filter(Boolean).map(decodeURIComponent);
    const route = this.routes.find((candidate) => candidate.method === method && candidate.pattern.length === segments.length && candidate.pattern.every((part, i) => part.startsWith(':') || part === segments[i]));
    if (!route) return refuse(404, 'RESOURCE_000', `The mock has no route for ${method} ${path}`);
    const params: Record<string, string> = {};
    route.pattern.forEach((part, i) => {
      if (part.startsWith(':')) params[part.slice(1)] = segments[i] as string;
    });
    const mutating = method !== 'GET' && method !== 'DELETE';
    const fingerprint = createHash('sha256').update(`${method} ${path}?${new URLSearchParams(query)} ${raw}`).digest('hex');
    if (mutating && key) {
      const seen = this.idempotent.get(key);
      if (seen) {
        if (seen.fingerprint !== fingerprint) return refuse(422, 'CONFLICT_005', 'This Idempotency-Key was already used for a different request.');
        if (!seen.reply) return refuse(409, 'CONFLICT_001', 'A request with this Idempotency-Key is currently being processed.');
        return { ...seen.reply, headers: { ...seen.reply.headers, 'idempotent-replayed': 'true' } };
      }
      this.idempotent.set(key, { fingerprint, reply: null });
    }
    const reply = await route.handler({ params, query, body: isObject(body) ? body : {} });
    if (mutating && key) {
      if (reply.status >= 500) this.idempotent.delete(key);
      else this.idempotent.set(key, { fingerprint, reply });
    }
    return reply;
  }

  private route(method: string, pattern: string, handler: Handler): void {
    this.routes.push({ method, pattern: pattern.split('/').filter(Boolean), handler });
  }

  private defineRoutes(): void {
    this.route('GET', '/v3/me', () => ok({ id: 'acct_mock_1', name: this.options.accountName ?? 'Brightline Fiber Demo' }));
    this.route('GET', '/v3/voice/voices', () => ok({ voices: VOICES, languages: ['en-US'] }));

    this.route('POST', '/v3/messages', (ctx) => this.sendMessage(ctx));
    this.route('GET', '/v3/messages/:id', (ctx) => this.messageStatus(ctx.params.id as string));

    this.route('GET', '/v3/templates', (ctx) => {
      const search = ctx.query.search?.toLowerCase();
      const items = this.templates.filter((t) => (!search || t.name.toLowerCase().includes(search)) && (!ctx.query.status || t.status === ctx.query.status));
      return paged(items.map((t) => this.templateJson(t)), 'templates', ctx.query);
    });
    this.route('POST', '/v3/templates', (ctx) => this.createTemplate(ctx.body));
    this.route('GET', '/v3/templates/:id', (ctx) => {
      const found = this.templates.find((t) => t.id === ctx.params.id);
      return found ? ok(this.templateJson(found)) : refuse(404, 'RESOURCE_002', 'Template not found');
    });
    this.route('PUT', '/v3/templates/:id', (ctx) => this.updateTemplate(ctx.params.id as string, ctx.body));
    this.route('DELETE', '/v3/templates/:id', (ctx) => {
      const at = this.templates.findIndex((t) => t.id === ctx.params.id);
      if (at < 0) return refuse(404, 'RESOURCE_002', 'Template not found');
      this.templates.splice(at, 1);
      return { status: 204, body: null };
    });

    this.route('GET', '/v3/voice/agents', (ctx) => paged(this.agents, 'agents', ctx.query));
    this.route('POST', '/v3/voice/agents', (ctx) => {
      const built = this.buildAgent(null, ctx.body, 'create');
      if ('errors' in built) return refuse(400, 'VALIDATION_001', 'The agent is invalid', built.errors);
      if (this.agents.length >= 20) return refuse(409, 'BUSINESS_031', 'Your account holds as many voice agents as it may.');
      if (ctx.body.sandbox === true) return ok({ ...built.agent, signing_secret: this.newSecret() }, 202);
      this.agents.push(built.agent);
      const secret = this.newSecret();
      this.secrets.set(built.agent.id as string, secret);
      return ok({ ...built.agent, signing_secret: secret }, 201);
    });
    this.route('GET', '/v3/voice/agents/:id', (ctx) => {
      const agent = this.agents.find((a) => a.id === ctx.params.id);
      return agent ? ok(agent) : refuse(404, 'RESOURCE_013', 'Voice agent not found');
    });
    this.route('PATCH', '/v3/voice/agents/:id', (ctx) => {
      const at = this.agents.findIndex((a) => a.id === ctx.params.id);
      const current = this.agents[at];
      if (!current) return refuse(404, 'RESOURCE_013', 'Voice agent not found');
      const built = this.buildAgent(current, ctx.body, 'patch');
      if ('errors' in built) return refuse(400, 'VALIDATION_001', 'The agent is invalid', built.errors);
      if (ctx.body.sandbox !== true) this.agents[at] = built.agent;
      return ok(built.agent);
    });
    this.route('DELETE', '/v3/voice/agents/:id', (ctx) => {
      const id = ctx.params.id as string;
      if (!this.agents.some((a) => a.id === id)) return refuse(404, 'RESOURCE_013', 'Voice agent not found');
      const inUse = this.numbers.some((n) => n.agent_id === id) || this.agents.some((a) => Array.isArray(a.transfer_targets) && a.transfer_targets.some((t) => isObject(t) && t.kind === 'agent' && t.value === id));
      if (inUse) return refuse(409, 'CONFLICT_014', 'A voice number or another agent still points at this agent.');
      this.agents.splice(this.agents.findIndex((a) => a.id === id), 1);
      this.secrets.delete(id);
      for (const connection of this.connections.filter((c) => c.agentId === id)) connection.ws.close(4003, 'agent deleted');
      return { status: 204, body: null };
    });
    this.route('POST', '/v3/voice/agents/:id/rotate-secret', (ctx) => {
      if (!this.agents.some((a) => a.id === ctx.params.id)) return refuse(404, 'RESOURCE_013', 'Voice agent not found');
      const secret = this.newSecret();
      this.secrets.set(ctx.params.id as string, secret);
      return ok({ signing_secret: secret });
    });

    this.route('GET', '/v3/channels/voice', () => ok(this.numbers.map((n) => this.numberJson(n))));
    this.route('POST', '/v3/channels/voice', (ctx) => {
      const number = text(ctx.body.number);
      if (!number || !E164.test(number)) return refuse(400, 'VALIDATION_002', 'Invalid phone number format');
      if (!this.owned.has(number)) return refuse(400, 'BUSINESS_022', 'This phone number is not owned by this account.');
      if (this.numbers.some((n) => n.number === number)) return refuse(409, 'CONFLICT_007', 'Calls are already on for this number.');
      const agentId = text(ctx.body.agent_id) ?? null;
      if (agentId && !this.agents.some((a) => a.id === agentId)) return refuse(404, 'RESOURCE_013', 'Voice agent not found');
      const record = this.addNumber(number, agentId ?? undefined);
      return ok({ ...this.numberJson(record, true), callback_secret: this.newSecret() }, 201);
    });
    this.route('PATCH', '/v3/channels/voice/:number', (ctx) => {
      const record = this.numbers.find((n) => n.number === ctx.params.number);
      if (!record) return refuse(404, 'RESOURCE_014', 'This number does not have calls turned on.');
      if ('agent_id' in ctx.body) {
        const agentId = ctx.body.agent_id;
        if (agentId !== null && !this.agents.some((a) => a.id === agentId)) return refuse(404, 'RESOURCE_013', 'Voice agent not found');
        if (ctx.body.sandbox !== true) {
          record.agent_id = agentId;
          record.updated_at = this.iso();
        }
      }
      return ok(this.numberJson(record, true));
    });

    this.route('POST', '/v3/voice/tokens', (ctx) => {
      const identity = text(ctx.body.identity) ?? '';
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(identity)) return refuse(400, 'VALIDATION_011', 'Voice identity is invalid');
      const number = text(ctx.body.number) ?? null;
      if (number && !this.numbers.some((n) => n.number === number)) return refuse(400, 'BUSINESS_024', 'This phone number is not voice-enabled for this account.');
      const ttl = typeof ctx.body.ttl === 'number' ? ctx.body.ttl : 900;
      const token: MockToken = { token: `vt_mock_${randomBytes(12).toString('hex')}`, identity, number, expiresAt: this.clock() + ttl * 1_000 };
      this.tokens.push(token);
      return ok({ token: token.token, identity, number, expires_at: new Date(token.expiresAt).toISOString() }, 201);
    });

    this.route('GET', '/v3/webhooks', (ctx) => paged(this.webhooks.map((h) => this.webhookJson(h, false)), 'webhooks', ctx.query));
    this.route('POST', '/v3/webhooks', (ctx) => {
      const url = text(ctx.body.endpoint_url);
      if (!url || !/^https?:\/\//.test(url)) return refuse(400, 'VALIDATION_001', 'The webhook is invalid', { endpoint_url: ['Must be an absolute URL.'] });
      const hook: MockWebhook = {
        id: uuid(this.next()),
        display_name: text(ctx.body.display_name) ?? 'Webhook',
        endpoint_url: url,
        event_types: Array.isArray(ctx.body.event_types) ? ctx.body.event_types.filter((t): t is string => typeof t === 'string') : [],
        is_active: true,
        signing_secret: this.newSecret(),
      };
      this.webhooks.push(hook);
      return ok(this.webhookJson(hook, true), 201);
    });
    this.route('POST', '/v3/webhooks/:id/test', (ctx) => this.testWebhook(ctx.params.id as string, text(ctx.body.event_type) ?? 'call.completed'));
  }

  private newSecret(): string {
    return `whsec_${randomBytes(24).toString('base64')}`;
  }

  private webhookJson(hook: MockWebhook, withSecret: boolean): Json {
    const { signing_secret, ...rest } = hook;
    return { ...rest, ...(withSecret && { signing_secret }) };
  }

  /** `moving` is true in the answer to the call that changed the binding, which Sent often reads as agent_pending. */
  private numberJson(record: Json, moving = false): Json {
    const agentId = text(record.agent_id) ?? null;
    const routes = agentId ? (moving || !this.bindsSettle ? 'agent_pending' : 'agent') : record.callback_url ? 'callback' : 'none';
    return { ...record, routes_to: routes };
  }

  private async testWebhook(id: string, eventType: string): Promise<Reply> {
    const hook = this.webhooks.find((candidate) => candidate.id === id);
    if (!hook) return refuse(404, 'RESOURCE_015', 'Webhook not found');
    const [field = 'call'] = eventType.split('.');
    const [delivery] = await this.deliverWebhook({ field, event: eventType, payload: { account_id: 'acct_mock_1', test: true } }, { url: hook.endpoint_url, secret: hook.signing_secret });
    const delivered = delivery !== undefined && delivery.status >= 200 && delivery.status < 300;
    return ok({ success: delivered, message: delivered ? 'The endpoint accepted the test event.' : `The endpoint answered ${delivery?.status ?? 0}.` });
  }

  // ----- messages

  private sendMessage(ctx: Context): Reply {
    const to = Array.isArray(ctx.body.to) ? ctx.body.to.filter((t): t is string => typeof t === 'string') : [];
    const ref = isObject(ctx.body.template) ? ctx.body.template : {};
    const name = text(ref.name);
    if (to.length === 0 || !name) return refuse(400, 'VALIDATION_001', 'Request validation failed', { ...(to.length === 0 && { to: ["'to' must contain at least one recipient"] }), ...(!name && { template: ["'template' must have either 'id' (non-empty GUID) or 'name' (non-empty string)"] }) });
    if (to.some((number) => !E164.test(number))) return refuse(400, 'VALIDATION_002', 'Invalid phone number format', { to: ['Use E.164 format such as +14155550123'] });
    const known = this.templates.filter((t) => t.name === name);
    if (known.length === 0) return refuse(404, 'RESOURCE_002', 'Template not found');
    const template = known.find((t) => t.status === 'APPROVED');
    if (!template) return refuse(400, 'BUSINESS_005', 'Template not approved for sending');
    const parameters: Record<string, string> = {};
    if (isObject(ref.parameters)) for (const [key, value] of Object.entries(ref.parameters)) if (typeof value === 'string') parameters[key] = value;
    const rendered = render(template, parameters);
    if ('missing' in rendered) return refuse(400, 'VALIDATION_001', 'Request validation failed', { [`template.parameters.${rendered.missing}`]: ['A value is required.'] });
    const blocked = to.find((number) => this.optedOut.has(number));
    if (blocked) return refuse(400, 'BUSINESS_004', `Contact ${mask(blocked)} has opted out`);

    const recipients = to.map((number) => {
      if (ctx.body.sandbox === true) return { to: number, message_id: uuid(0xf000 + this.next()), channel: 'sms', body: rendered.body };
      const message: MockMessage = { id: uuid(this.next()), to: number, template: name, parameters, body: rendered.body, createdAt: this.clock(), idempotencyKey: null, forced: null };
      this.messages.push(message);
      return { to: number, message_id: message.id, channel: 'sms', body: rendered.body };
    });
    return ok({ status: 'QUEUED', template_id: template.id, template_name: name, recipients }, 202);
  }

  private messageStatus(id: string): Reply {
    const message = this.messages.find((candidate) => candidate.id === id);
    if (!message) return refuse(404, 'RESOURCE_003', 'Message not found');
    const status = this.statusOf(message);
    const { sentAfterMs = 300, deliveredAfterMs = 1_200 } = this.options.delivery ?? {};
    const steps: Array<[string, number]> = [['QUEUED', 0], ['SENT', sentAfterMs], ['DELIVERED', deliveredAfterMs]];
    const events = message.forced
      ? [{ status: 'QUEUED', timestamp: new Date(message.createdAt).toISOString() }, { status, timestamp: this.iso(), reason: message.forced.reason, reason_code: message.forced.reasonCode }]
      : steps.filter(([, after]) => this.clock() - message.createdAt >= after).map(([name, after]) => ({ status: name, timestamp: new Date(message.createdAt + after).toISOString() }));
    return ok({
      id: message.id,
      status,
      channel: 'sms',
      phone: message.to,
      template_name: message.template,
      price: status === 'DELIVERED' ? 0.0079 : null,
      reason: message.forced?.reason ?? null,
      reason_code: message.forced?.reasonCode ?? null,
      events,
    });
  }

  // ----- templates

  private templateJson(template: MockTemplate): Json {
    return { id: template.id, name: template.name, category: template.category, language: template.language, status: template.status, definition: template.definition, is_published: template.status === 'APPROVED', created_at: new Date(template.createdAt).toISOString(), customer_id: 'acct_mock_1' };
  }

  private createTemplate(body: Json): Reply {
    const category = (text(body.category) ?? 'UTILITY').toUpperCase();
    const errors = templateErrors(category, body.definition, this.configOk(body.definition));
    if (Object.keys(errors).length > 0) return refuse(400, 'VALIDATION_001', 'Request validation failed', errors);
    const requested = text(body.name);
    const named = requested && !this.options.ignoreTemplateNameOnCreate ? requested : `tmpl_${this.next()}`;
    if (named.startsWith('sent_')) return refuse(400, 'VALIDATION_001', 'Request validation failed', { name: ["The 'sent_' prefix is reserved."] });
    const template: MockTemplate = { id: uuid(this.next()), name: named, category, language: text(body.language) ?? 'en_US', status: 'DRAFT', definition: body.definition as Json, createdAt: this.clock() };
    if (body.sandbox === true) return ok(this.templateJson({ ...template, id: uuid(0xf000 + this.next()) }), 202);
    this.templates.push(template);
    if (body.submit_for_review === true) this.review(template);
    return ok(this.templateJson(template), 201);
  }

  private configOk(definition: unknown): boolean {
    const config = isObject(definition) && isObject(definition.authenticationConfig) ? definition.authenticationConfig : undefined;
    const minutes = config?.codeExpirationMinutes;
    return typeof minutes !== 'number' || (minutes >= 1 && minutes <= 90);
  }

  private review(template: MockTemplate): Reply | undefined {
    if (this.options.refuseAuthenticationReview && template.category === 'AUTHENTICATION') {
      return refuse(400, 'VALIDATION_001', 'Request validation failed');
    }
    template.status = this.options.review?.(template) ?? 'PENDING';
    return undefined;
  }

  private updateTemplate(id: string, body: Json): Reply {
    const template = this.templates.find((t) => t.id === id);
    if (!template) return refuse(404, 'RESOURCE_002', 'Template not found');
    const renameOnly = 'name' in body && !('definition' in body) && !('category' in body) && !('language' in body) && body.submit_for_review !== true;
    if (!renameOnly && template.status === 'PENDING') return refuse(409, 'CONFLICT_006', 'This template is in review; its definition, category and language are frozen until the review completes');
    if (!renameOnly && ['PAUSED', 'DISABLED', 'REVOKED'].includes(template.status)) return refuse(400, 'VALIDATION_001', 'Request validation failed', { request: ['Template (except display name) cannot be updated unless it is in draft or rejected status'] });
    const category = (text(body.category) ?? template.category).toUpperCase();
    const definition = 'definition' in body && body.definition !== null ? body.definition : template.definition;
    const errors = templateErrors(category, definition, this.configOk(definition));
    if (Object.keys(errors).length > 0) return refuse(400, 'VALIDATION_001', 'Request validation failed', errors);
    if (body.sandbox === true) return ok(this.templateJson(template));
    if (text(body.name)) template.name = text(body.name) as string;
    template.category = category;
    template.definition = definition as Json;
    template.language = text(body.language) ?? template.language;
    if (body.submit_for_review === true && (template.status === 'DRAFT' || template.status === 'REJECTED' || template.status === 'APPROVED')) {
      const refused = this.review(template);
      if (refused) return refused;
    }
    return ok(this.templateJson(template));
  }

  // ----- agents

  private buildAgent(base: Json | null, body: Json, mode: 'create' | 'patch'): { agent: Json } | { errors: Record<string, string[]> } {
    const errors: Record<string, string[]> = {};
    const add = (field: string, message: string) => {
      errors[field] = [...(errors[field] ?? []), message];
    };
    const fields = ['name', 'session_type', 'websocket_url', 'speech', 'audio', 'greeting', 'tools', 'transfer_targets', 'fallback', 'limits', 'transcripts'];
    if (mode === 'patch' && !fields.some((field) => field in body)) return { errors: { request: ['The body names no field.'] } };
    const has = (field: string) => field in body;

    const name = has('name') ? text(body.name)?.trim() : text(base?.name);
    if (!name || name.length > 100) add('name', 'Required, 1 to 100 characters.');
    const sessionType = (has('session_type') ? text(body.session_type) : text(base?.session_type))?.toLowerCase();
    if (sessionType !== 'text' && sessionType !== 'audio') add('session_type', 'Must be text or audio.');

    let websocketUrl = text(base?.websocket_url) ?? null;
    if (has('websocket_url')) {
      websocketUrl = text(body.websocket_url) ?? null;
      if (websocketUrl !== null && !/^wss:\/\/[^@/]+(\/.*)?$/.test(websocketUrl)) add('websocket_url', 'Must be an absolute wss:// URL without credentials.');
    }

    const targets = this.parties(has('transfer_targets') ? body.transfer_targets : base?.transfer_targets, 'transfer_targets', add, true);
    const fallbackInput = has('fallback') ? body.fallback : base?.fallback;
    const fallback = isObject(fallbackInput) ? this.parties([fallbackInput], 'fallback', add, false)[0] ?? null : null;

    let tools: string[];
    if (has('tools') && Array.isArray(body.tools)) {
      tools = TOOLS.filter((tool) => (body.tools as unknown[]).includes(tool));
      (body.tools as unknown[]).forEach((tool, i) => {
        if (typeof tool !== 'string' || !TOOLS.includes(tool)) add(`tools[${i}]`, `Must be one of ${TOOLS.join(', ')}.`);
      });
    } else if (has('tools') || mode === 'create') {
      tools = TOOLS.filter((tool) => tool === 'hangup' || tool === 'send_dtmf' || tool === 'hold' || (tool === 'transfer' && targets.length > 0));
    } else {
      tools = Array.isArray(base?.tools) ? base.tools.filter((t): t is string => typeof t === 'string') : [];
      if (has('transfer_targets') && targets.length === 0) tools = tools.filter((tool) => tool !== 'transfer');
    }
    if (tools.includes('transfer') && targets.length === 0) add('transfer_targets', 'Required when tools includes transfer: name at least one target.');

    const typeChanged = mode === 'patch' && has('session_type') && sessionType !== base?.session_type;
    let speech: Json | null = null;
    let audio: Json | null = null;
    let greeting: string | null = null;
    if (sessionType === 'text') {
      const current = typeChanged ? undefined : base?.speech;
      const given = has('speech') ? body.speech : current;
      const spec = isObject(given) ? given : {};
      speech = { setting: 'standard', voice: text(spec.voice) ?? 'emma', language: text(spec.language) ?? 'en-US' };
      if (!VOICES.some((voice) => voice.name === (speech as Json).voice)) add('speech.voice', 'Not a name from the voice catalogue.');
      if (has('audio') && body.audio !== null) add('audio', 'An audio setting is not allowed on a text agent.');
      const givenGreeting = has('greeting') ? body.greeting : typeChanged ? null : base?.greeting;
      greeting = text(givenGreeting) ?? null;
      if (greeting !== null && (greeting.length < 1 || greeting.length > 4_096)) add('greeting', 'Must be 1 to 4,096 characters.');
    } else if (sessionType === 'audio') {
      if (has('speech') && body.speech !== null) add('speech', 'A speech setting is not allowed on an audio agent.');
      if (has('greeting') && body.greeting !== null) add('greeting', 'A greeting is not allowed on an audio agent.');
      const given = has('audio') ? body.audio : typeChanged ? null : base?.audio;
      const rate = isObject(given) && typeof given.sample_rate === 'number' ? given.sample_rate : 16_000;
      if (![8_000, 16_000, 24_000].includes(rate)) add('audio.sample_rate', 'Must be 8000, 16000 or 24000.');
      audio = { sample_rate: rate };
    }

    const limitsGiven = has('limits') ? body.limits : base?.limits;
    const limitsSpec = isObject(limitsGiven) ? limitsGiven : {};
    const limits = {
      max_call_seconds: typeof limitsSpec.max_call_seconds === 'number' ? limitsSpec.max_call_seconds : 3_600,
      max_concurrent_calls: typeof limitsSpec.max_concurrent_calls === 'number' ? limitsSpec.max_concurrent_calls : 10,
      allowed_countries: Array.isArray(limitsSpec.allowed_countries) ? limitsSpec.allowed_countries : null,
    };
    if (limits.max_call_seconds < 60 || limits.max_call_seconds > 14_400) add('limits.max_call_seconds', 'Must be 60 to 14,400.');
    if (limits.max_concurrent_calls < 1 || limits.max_concurrent_calls > 50) add('limits.max_concurrent_calls', 'Must be 1 to 50.');

    const transcriptsGiven = has('transcripts') ? body.transcripts : base?.transcripts;
    const transcriptsSpec = isObject(transcriptsGiven) ? transcriptsGiven : {};
    const transcripts = { store: transcriptsSpec.store === true, retention_days: typeof transcriptsSpec.retention_days === 'number' ? transcriptsSpec.retention_days : 30 };

    if (Object.keys(errors).length > 0) return { errors };
    const agent: Json = {
      id: text(base?.id) ?? `agent_${uuid(this.next())}`,
      name,
      session_type: sessionType,
      websocket_url: websocketUrl,
      speech,
      audio,
      greeting,
      tools,
      transfer_targets: targets,
      fallback,
      limits,
      transcripts,
      created_at: text(base?.created_at) ?? this.iso(),
      updated_at: base ? this.iso() : null,
    };
    return { agent };
  }

  private parties(input: unknown, field: string, add: (field: string, message: string) => void, many: boolean): Json[] {
    if (input === null || input === undefined) return [];
    const list = Array.isArray(input) ? input : [input];
    if (many && list.length > 20) add(field, 'At most 20 entries.');
    const found: Json[] = [];
    for (const [i, party] of list.entries()) {
      const at = many ? `${field}[${i}]` : field;
      if (!isObject(party) || typeof party.kind !== 'string' || typeof party.value !== 'string') add(at, 'Each party needs a kind and a value.');
      else if (!['number', 'user', 'agent'].includes(party.kind)) add(at, 'kind must be number, user or agent.');
      else if (party.kind === 'number' && !E164.test(party.value)) add(at, 'A number is written in E.164.');
      else if (!found.some((other) => other.kind === party.kind && other.value === party.value)) found.push({ kind: party.kind, value: party.value });
    }
    return found;
  }

  // ----- WebSocket: Sent's side of the voice agent protocol

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuseUpgrade = (status: number, reason: string) => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? '/', 'http://mock');
    const protocols = (text(req.headers['sec-websocket-protocol']) ?? '').split(',').map((p) => p.trim());
    const agentId = url.searchParams.get('agent_id');
    if (url.pathname !== CONNECT_PATH) refuseUpgrade(404, 'Not Found');
    else if (text(req.headers.authorization)?.replace(/^Bearer\s+/i, '') !== this.apiKey) refuseUpgrade(401, 'Unauthorized');
    else if (!agentId || !protocols.includes(SUBPROTOCOL)) refuseUpgrade(400, 'Bad Request');
    else if (!this.agents.some((agent) => agent.id === agentId)) refuseUpgrade(404, 'Not Found');
    else this.sockets.handleUpgrade(req, socket, head, (ws) => this.accept(ws, agentId));
  }

  private accept(ws: WebSocket, agentId: string): void {
    const heartbeatMs = Math.max(1_000, this.options.heartbeatMs ?? 5_000);
    const connection: AgentConnection = {
      ws,
      agentId,
      sessions: new Set(),
      heartbeat: setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'ping', ts: Date.now() })), heartbeatMs),
    };
    this.connections.push(connection);
    ws.on('message', (data, isBinary) => this.onAgentMessage(connection, data, isBinary));
    ws.on('close', () => this.onClose(connection));
    ws.on('error', () => undefined);
    ws.send(JSON.stringify(encode({ type: 'connection.ready', protocol_version: PROTOCOL_VERSION, heartbeat_interval_ms: heartbeatMs, max_sessions: 50 })));
    for (const wake of this.connectionWaiters.splice(0)) wake();
  }

  private onClose(connection: AgentConnection): void {
    clearInterval(connection.heartbeat);
    this.connections.splice(this.connections.indexOf(connection), 1);
    for (const id of connection.sessions) {
      const session = this.live.get(id);
      if (session) this.finish(session, 'agent_unreachable', false);
    }
  }

  private sendToAgent(connection: AgentConnection, frame: Parameters<typeof encode>[0], session?: LiveSession): void {
    const data = encode(frame);
    session?.record.frames.push({ from: 'sent', frame: data });
    if (connection.ws.readyState === connection.ws.OPEN) connection.ws.send(JSON.stringify(data));
  }

  private refuseFrame(connection: AgentConnection, code: string, message: string, frame?: { type?: unknown; session_id?: unknown }): void {
    const sessionId = text(frame?.session_id);
    const frameType = text(frame?.type);
    this.sendToAgent(connection, { type: 'error', error: { code, message }, ...(sessionId && { session_id: sessionId }), ...(frameType && { frame_type: frameType }) });
  }

  /** Reads one frame from the agent. Answers an error frame and returns undefined for anything Sent refuses. */
  private readFrame(connection: AgentConnection, data: RawData, isBinary: boolean): Json | undefined {
    if (isBinary) {
      this.refuseFrame(connection, 'frame_not_allowed', 'Binary audio is not allowed in a text session.');
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      this.refuseFrame(connection, 'invalid_frame', 'The frame is not valid JSON.');
      return undefined;
    }
    let frame: Json;
    try {
      frame = decode(parsed) as Json;
    } catch (err) {
      this.refuseFrame(connection, 'invalid_frame', err instanceof FrameError ? err.message : 'The frame is invalid.', isObject(parsed) ? parsed : {});
      return undefined;
    }
    const type = text(frame.type) as string;
    if (type === 'pong') return undefined;
    if (FROM_SENT.has(type)) this.refuseFrame(connection, 'frame_not_allowed', `${type} is sent by Sent, not by an agent.`, frame);
    else if (!FROM_AGENT.has(type)) this.refuseFrame(connection, 'unknown_frame_type', `Unknown frame type ${type}.`, frame);
    else if (type === 'session.resume') this.refuseFrame(connection, 'resume_failed', 'The mock does not resume sessions.', frame);
    else return frame;
    return undefined;
  }

  private onAgentMessage(connection: AgentConnection, data: RawData, isBinary: boolean): void {
    const frame = this.readFrame(connection, data, isBinary);
    if (!frame) return;
    const type = text(frame.type) as string;
    const sessionId = text(frame.session_id) ?? '';
    const session = this.live.get(sessionId);
    if (!session || session.connection !== connection) {
      this.refuseFrame(connection, this.finished.has(sessionId) ? 'session_ended' : 'unknown_session', 'No live session has that id on this connection.', frame);
      return;
    }
    session.record.frames.push({ from: 'agent', frame });
    if (type === 'agent.say') {
      session.pieces.push(text(frame.text) ?? '');
      if (frame.last !== false) {
        const utterance = session.pieces.join(' ');
        session.pieces = [];
        session.record.says.push(utterance);
        session.record.transcript.push({ who: 'agent', text: utterance });
      }
    } else if (type === 'agent.clear') {
      session.pieces = [];
    } else if (type === 'tool.call') {
      this.runTool(session, frame);
    }
    this.wake(session);
  }

  private wake(session: LiveSession): void {
    for (const waiter of session.waiters.splice(0)) waiter();
  }

  private runTool(session: LiveSession, frame: Json): void {
    const callRef = text(frame.call_ref) as string;
    const name = text(frame.name) ?? '';
    const args = isObject(frame.arguments) ? frame.arguments : {};
    const record: ToolRecord = { callRef, name, arguments: args, ok: true, error: null };
    session.record.tools.push(record);
    const answer = (okay: boolean, code?: string, message?: string) => {
      record.ok = okay;
      record.error = okay ? null : { code: code ?? 'failed', message: message ?? 'The tool did not work.' };
      this.sendToAgent(session.connection, { type: 'tool.result', session_id: session.record.sessionId, call_ref: callRef, ok: okay, ...(!okay && { error: record.error as { code: string; message: string } }) }, session);
    };

    const allowed = Array.isArray(session.agent.tools) ? session.agent.tools : [];
    if (session.refs.has(callRef)) {
      answer(false, 'invalid_arguments', 'call_ref was used before in this session.');
      return;
    }
    session.refs.add(callRef);
    if (!TOOLS.includes(name)) {
      answer(false, 'unknown_tool', `There is no tool ${name}.`);
    } else if (!allowed.includes(name)) {
      answer(false, 'tool_not_allowed', `The agent may not use ${name}.`);
    } else if (name === 'hangup') {
      answer(true);
      session.record.agentHungUp = true;
      this.finish(session, 'agent_hung_up', true);
    } else if (name === 'transfer') {
      const to = isObject(args.to) ? args.to : {};
      const targets = Array.isArray(session.agent.transfer_targets) ? session.agent.transfer_targets.filter(isObject) : [];
      if (typeof to.kind !== 'string' || typeof to.value !== 'string') {
        answer(false, 'invalid_arguments', 'transfer needs a target in to.');
      } else if (!targets.some((target) => target.kind === to.kind && target.value === to.value)) {
        answer(false, 'target_not_allowed', 'The agent may not transfer to this number.');
      } else if (to.kind !== 'number' || !session.transferConnects) {
        answer(false, 'failed', 'The transfer did not connect.');
      } else {
        answer(true);
        session.record.transferredTo = to.value;
        this.finish(session, 'transferred', true);
      }
    } else {
      answer(true);
    }
  }

  private finish(session: LiveSession, reason: string, notify: boolean): void {
    if (session.record.ended) return;
    const durationMs = Math.max(0, Date.now() - session.startedAt);
    session.record.ended = { reason, durationMs };
    if (notify) this.sendToAgent(session.connection, { type: 'session.end', session_id: session.record.sessionId, reason, duration_ms: durationMs }, session);
    // When Sent connected in, it closes the socket with 1000 once the session has ended.
    if (notify && session.connection.dialed) session.connection.ws.close(1000);
    this.live.delete(session.record.sessionId);
    this.finished.add(session.record.sessionId);
    session.connection.sessions.delete(session.record.sessionId);
    this.wake(session);
  }

  async waitForAgent(agentId?: string, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.connections.some((c) => !c.dialed && (!agentId || c.agentId === agentId))) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`No agent connected${agentId ? ` as ${agentId}` : ''} within ${timeoutMs} ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.timers.add(timer);
        this.connectionWaiters.push(() => {
          clearTimeout(timer);
          this.timers.delete(timer);
          resolve();
        });
      });
    }
  }

  private pickAgent(options: StartCallOptions): { agent: Json; to: string } {
    const bound = options.to ? this.numbers.find((n) => n.number === options.to) : undefined;
    const agentId = options.agentId ?? text(bound?.agent_id) ?? this.connections.find((c) => !c.dialed)?.agentId ?? text(this.agents[0]?.id);
    const agent = this.agents.find((candidate) => candidate.id === agentId);
    if (!agent) throw new Error('The mock cannot tell which agent takes the call. Pass agentId or call a bound number.');
    const own = this.numbers.find((n) => n.agent_id === agent.id);
    return { agent, to: options.to ?? text(own?.number) ?? '+14155550199' };
  }

  async startCall(options: StartCallOptions): Promise<CallHandle> {
    const { agent, to } = this.pickAgent(options);
    const agentId = agent.id as string;
    if (agent.session_type !== 'text') throw new Error('The mock speaks text sessions only.');
    await this.waitForAgent(agentId, options.connectTimeoutMs ?? 3_000);
    const connection = this.connections.find((c) => c.agentId === agentId && !c.dialed) as AgentConnection;
    return this.beginCall(connection, agent, to, options);
  }

  private async beginCall(connection: AgentConnection, agent: Json, to: string, options: StartCallOptions & { sessionId?: string }): Promise<CallHandle> {
    const agentId = agent.id as string;
    const n = this.next();
    const record: CallRecord = {
      sessionId: options.sessionId ?? `vs_${uuid(n)}`,
      callId: `call_${uuid(n)}`,
      agentId,
      from: options.from,
      to,
      transcript: [],
      says: [],
      tools: [],
      frames: [],
      ended: null,
      transferredTo: null,
      agentHungUp: false,
    };
    const session: LiveSession = { record, connection, agent, pieces: [], refs: new Set<string>(), startedAt: Date.now(), transferConnects: options.transferConnects !== false, waiters: [] };
    this.calls.push(record);
    this.live.set(record.sessionId, session);
    connection.sessions.add(record.sessionId);

    const limits = isObject(agent.limits) ? agent.limits : {};
    const speech = isObject(agent.speech) ? agent.speech : {};
    this.sendToAgent(
      connection,
      {
        type: 'session.start',
        session_id: record.sessionId,
        call_id: record.callId,
        agent_id: agentId,
        direction: 'inbound',
        from: options.from ? { kind: 'number', value: options.from } : { kind: 'anonymous' },
        to: { kind: 'number', value: to },
        session_type: 'text',
        started_at: this.iso(),
        ...(text(speech.language) && { language: text(speech.language) }),
        ...(typeof limits.max_call_seconds === 'number' && { max_duration_ms: limits.max_call_seconds * 1_000 }),
      },
      session,
    );

    const settleMs = options.settleMs ?? 60;
    const turnTimeoutMs = options.turnTimeoutMs ?? 3_000;
    const turnSince = (mark: { says: number; tools: number }, timedOut: boolean): CallTurn => ({ says: record.says.slice(mark.says), tools: record.tools.slice(mark.tools), ended: record.ended !== null, timedOut });
    const awaitTurn = async (mark: { says: number; tools: number }, settle: number, timeout: number): Promise<boolean> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        if (record.ended) return false;
        const complete = record.says.length > mark.says || record.tools.length > mark.tools;
        const wait = complete ? settle : deadline - Date.now();
        if (wait <= 0) return !complete;
        const active = await this.activity(session, wait);
        if (!active) return !complete;
        if (complete && Date.now() > deadline) return false;
      }
    };

    const openingMark = { says: 0, tools: 0 };
    await awaitTurn(openingMark, settleMs, options.openingTimeoutMs ?? 400);
    const opening = turnSince(openingMark, false);

    return {
      record,
      opening,
      say: async (utterance, turn = {}) => {
        if (record.ended) throw new Error(`The call has ended (${record.ended.reason})`);
        const mark = { says: record.says.length, tools: record.tools.length };
        record.transcript.push({ who: 'caller', text: utterance });
        this.sendToAgent(connection, { type: 'user.said', session_id: record.sessionId, text: utterance, ...(turn.correction ? { correction: true } : {}) }, session);
        const timedOut = await awaitTurn(mark, turn.settleMs ?? settleMs, turn.timeoutMs ?? turnTimeoutMs);
        return turnSince(mark, timedOut);
      },
      hangUp: async () => {
        if (!record.ended) this.finish(session, 'caller_hung_up', true);
        await sleep(settleMs);
      },
      waitForEnd: async (timeoutMs = 3_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!record.ended) {
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`The call did not end within ${timeoutMs} ms`);
          await this.activity(session, left);
        }
      },
    };
  }

  private activity(session: LiveSession, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        const at = session.waiters.indexOf(wake);
        if (at >= 0) session.waiters.splice(at, 1);
        resolve(false);
      }, ms);
      this.timers.add(timer);
      const wake = () => {
        clearTimeout(timer);
        this.timers.delete(timer);
        resolve(true);
      };
      session.waiters.push(wake);
    });
  }

  async call(script: ScriptedCall): Promise<CallRecord> {
    return this.play(await this.startCall(script), script);
  }

  /** Plays a scripted call on a handle: the caller says each line, then hangs up unless the script says not to. */
  private async play(handle: CallHandle, script: ScriptedCall): Promise<CallRecord> {
    const turns: CallTurn[] = [handle.opening];
    for (const line of script.said) {
      if (handle.record.ended) break;
      const utterance = typeof line === 'function' ? line(handle.record, turns) : line;
      if (utterance === null || utterance === undefined) continue;
      turns.push(await handle.say(utterance));
    }
    if (script.hangUp !== false && !handle.record.ended) await handle.hangUp();
    return handle.record;
  }

  async callIn(script: DialScript): Promise<CallRecord> {
    const result = await this.dial(script);
    if (!result.handle) throw new Error(`The app refused the handshake with ${result.status}`);
    return this.play(result.handle, script);
  }

  /**
   * Sent connects in: the mock opens a WebSocket to the app's address with the signed handshake, sends
   * `connection.ready` for one session and then `session.start`. An answer other than 101 comes back as the status.
   */
  async dial(options: DialOptions): Promise<DialResult> {
    const { agent, to } = this.pickAgent(options);
    if (agent.session_type !== 'text') throw new Error('The mock speaks text sessions only.');
    const agentId = agent.id as string;
    const sessionId = options.sessionId ?? `vs_${uuid(this.next())}`;
    const tamper = options.tamper ?? {};
    const signedId = tamper.wrongAgentId ? 'agent_00000000-0000-4000-8000-0000000000ee' : agentId;
    const seconds = Math.floor(this.clock() / 1000) - (tamper.staleTimestamp ? 3_600 : 0);
    const secret = tamper.badSignature ? `whsec_${Buffer.from('not-the-agent-secret').toString('base64')}` : options.secret;
    const headers = {
      'X-Webhook-ID': signedId,
      'X-Webhook-Event-ID': sessionId,
      'X-Webhook-Timestamp': String(seconds),
      'X-Webhook-Signature': signBody(secret, signedId, seconds, ''),
    };
    const ws = new WebSocket(options.url, SUBPROTOCOL, { headers, handshakeTimeout: 5_000 });
    const answer = Promise.withResolvers<{ status: number; body: string }>();
    ws.once('open', () => answer.resolve({ status: 101, body: '' }));
    ws.once('unexpected-response', (_request, response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => answer.resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    ws.once('error', answer.reject);
    const outcome = await answer.promise;
    if (outcome.status !== 101) return { status: outcome.status, handle: null, body: outcome.body };

    const connection: AgentConnection = {
      ws,
      agentId,
      dialed: true,
      sessions: new Set(),
      heartbeat: setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'ping', ts: Date.now() })), Math.max(1_000, this.options.heartbeatMs ?? 5_000)),
    };
    this.connections.push(connection);
    ws.on('message', (data, isBinary) => this.onAgentMessage(connection, data, isBinary));
    ws.on('close', () => this.onClose(connection));
    ws.on('error', () => undefined);
    this.sendToAgent(connection, { type: 'connection.ready', protocol_version: PROTOCOL_VERSION, heartbeat_interval_ms: Math.max(1_000, this.options.heartbeatMs ?? 5_000), max_sessions: 1 });
    return { status: 101, handle: await this.beginCall(connection, agent, to, { ...options, sessionId }), body: '' };
  }

  /** Drops every agent connection without a close frame, as a lost network does. */
  closeConnections(): void {
    for (const connection of [...this.connections]) connection.ws.terminate();
  }

  close(): Promise<void> {
    this.closed ??= (async () => {
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
      for (const connection of [...this.connections]) {
        clearInterval(connection.heartbeat);
        connection.ws.terminate();
      }
      this.sockets.close();
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      });
    })();
    return this.closed;
  }
}

/** Starts the mock on a free local port. Call `close()` when done. */
export async function startMockSent(options: MockSentOptions = {}): Promise<MockSent> {
  const server = new MockSentServer(options);
  await server.listen();
  return server;
}
