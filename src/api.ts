import { randomBytes } from 'node:crypto';
import { AdminAuth, clientAddress, isLoopbackRequest, sameOrigin, WindowCounter } from './auth';
import type { Config } from './config';
import type { NumberInfo, SentAdmin } from './messenger';
import { MessengerError } from './messenger-types';
import { renderBillPage, renderExpiredPage } from './bill-page';
import { LINK_KINDS, linkBaseKind, sampleBill, verifyBillToken } from './links';
import { maskPhone } from './phone';
import type { Services } from './services';
import { readWebhookHeaders, verifyWebhook } from './signature';
import type { CallEvent, CallRow, TextRow } from './store';
import { VOICE_PATH } from './voice-server';

/** The most bytes any request body may hold. Webhooks, logins and every other call are far smaller. */
export const MAX_BODY_BYTES = 32_768;
const DEFAULT_CALL_LIMIT = 100;
const MAX_CALL_LIMIT = 200;
const READINESS_TTL_MS = 30_000;
const TOKEN_SECONDS = 900;
const TOKEN_LIMIT = 10;
const TOKEN_WINDOW_MS = 60_000;

/** The part of the Sent account client that the dashboard reads. `SentAdmin` satisfies it. */
export type SentAccount = Pick<SentAdmin, 'getAgent' | 'findTemplates' | 'voiceNumbers' | 'mintVoiceToken'>;

export interface ApiDeps {
  services: Services;
  /** Reads the Sent account for readiness and browser calls. Without it those routes report that Sent is not reachable. */
  sent?: SentAccount | null;
  /**
   * Reads the delivery status of recent texts from Sent. A host that runs no timer passes it, and the call list and the
   * call detail run it before they answer, so that the statuses on the page are current without a webhook.
   */
  refreshStatuses?: () => Promise<void>;
  /** The longest a refresh may delay an answer. The default is 3 seconds. */
  refreshCapMs?: number;
}

const REFRESH_CAP_MS = 3_000;

/** What the transport knows about the caller of a request and the request object does not. */
export interface RequestInfo {
  remoteAddress?: string | undefined;
}

export interface Api {
  handle(request: Request, info?: RequestInfo): Promise<Response>;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

const failure = (status: number, error: string, code: string, headers: Record<string, string> = {}) => json({ error, code }, status, headers);

/** Reads the body up to the cap. A declared length over the cap is refused before a byte is read. */
export async function readBytes(request: Request, max = MAX_BODY_BYTES): Promise<Buffer> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > max) throw new ApiError(413, 'The request is too large.', 'too_large');
  if (!request.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new ApiError(413, 'The request is too large.', 'too_large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = (await readBytes(request)).toString('utf8');
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch {
    throw new ApiError(400, 'The request body is not valid JSON.', 'bad_json');
  }
}

// ---------------------------------------------------------------------------------------------
// Views: what the dashboard sees. Numbers are masked, and no code or full number is ever included.

const secondsBetween = (start: string, end: string | null): number | null => (end === null ? null : Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000)));

export function callView(call: CallRow) {
  return {
    id: call.id,
    caller: call.callerMasked,
    customerName: call.customerName,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    durationSeconds: secondsBetween(call.startedAt, call.endedAt),
    live: call.endedAt === null,
    state: call.state,
    verified: call.state === 'verified',
    transferred: call.transferred,
    flaggedReason: call.flaggedReason,
    endReason: call.endReason,
  };
}

export function textView(text: TextRow) {
  return {
    id: text.id,
    kind: text.kind,
    linkKind: text.linkKind,
    to: text.toMasked,
    template: text.template,
    status: text.status,
    price: text.price,
    reason: text.reason,
    attempts: text.attempts,
    createdAt: text.createdAt,
    canRefresh: text.messageId !== null,
  };
}

const eventView = (event: CallEvent) => ({ id: event.id, kind: event.kind, detail: event.detail, at: event.at });

// ---------------------------------------------------------------------------------------------
// Readiness

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** What to do about it. Null when the check passed. */
  fix: string | null;
}

export interface Readiness {
  status: 'ok' | 'warn' | 'fail';
  checks: Check[];
  checkedAt: string;
}

const check = (id: string, label: string, status: CheckStatus, detail: string, fix: string | null = null): Check => ({ id, label, status, detail, fix: status === 'ok' ? null : fix });

/** What Sent said, in words that are safe to show. */
function describeSentError(error: unknown): string {
  return error instanceof MessengerError ? error.message : 'Sent could not be reached.';
}

const NOT_CHECKED = 'Not checked because the Sent API key is not set.';
const SENT_FIX = 'Check SENT_DM_API_KEY and that this machine can reach api.sent.dm, then check again.';

async function attempt<T>(read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    return { ok: false, message: describeSentError(error) };
  }
}

/** Which database holds the calls, and whether that suits the host. The address is never shown. */
function databaseCheck(config: Config): Check {
  if (config.databaseUrl) return check('database', 'Database', 'ok', 'Calls and texts are stored in Postgres, named by DATABASE_URL.');
  if (config.voiceMode === 'serve') {
    return check('database', 'Database', 'warn', 'Calls and texts are stored in a SQLite file. A host that gives each function a fresh disk, such as Vercel, loses them.', 'Set DATABASE_URL to a Postgres database.');
  }
  return check('database', 'Database', 'ok', 'Calls and texts are stored in a SQLite file on this machine.');
}

function localChecks(config: Config): Check[] {
  const checks: Check[] = [];
  checks.push(
    config.llm.apiKey
      ? check('llm', 'Language model', 'ok', `LLM_API_KEY is set for ${config.llm.provider}, model ${config.llm.model}.`)
      : check('llm', 'Language model', 'fail', 'LLM_API_KEY is not set, so the agent cannot answer.', 'Set LLM_API_KEY to the key of the provider in LLM_PROVIDER.'),
  );

  let validUrl = true;
  try {
    new URL(config.linkBaseUrl);
  } catch {
    validUrl = false;
  }
  const linkKind = linkBaseKind(config);
  if (!validUrl) checks.push(check('link_base', 'Link address', 'fail', 'LINK_BASE_URL is not a web address.', 'Set LINK_BASE_URL to the address of the page that opens when a caller taps a link.'));
  else if (linkKind === 'example')
    checks.push(check('link_base', 'Link address', 'warn', `Links in texts start with ${config.linkBaseUrl}, which is an example address and does not open for callers.`, 'Set LINK_BASE_URL to the address of your own help site.'));
  else if (linkKind === 'loopback')
    checks.push(check('link_base', 'Link address', 'warn', 'Links open only on this computer. Set PUBLIC_BASE_URL to a public address, for example a tunnel, so a phone can open them.', 'Set PUBLIC_BASE_URL to a public address, for example a tunnel.'));
  else if (!config.linkBaseUrl.startsWith('https://')) checks.push(check('link_base', 'Link address', 'warn', 'Links in texts use plain http.', 'Use an https address in LINK_BASE_URL.'));
  else checks.push(check('link_base', 'Link address', 'ok', `Links in texts start with ${config.linkBaseUrl}.`));

  checks.push(
    config.webhookSecret
      ? check('webhook', 'Delivery webhook', 'ok', 'WEBHOOK_SECRET is set, so delivery statuses from Sent are accepted at /webhooks/sent.')
      : check(
          'webhook',
          'Delivery webhook',
          'ok',
          config.voiceMode === 'serve'
            ? 'Delivery status is read from Sent when the dashboard is opened and after each call. A webhook is optional and gives faster updates; run npm run setup:webhook to add one.'
            : 'Delivery status is read from Sent every few seconds. A webhook is optional and gives faster updates; run npm run setup:webhook to add one.',
        ),
  );
  checks.push(databaseCheck(config));
  if (config.voiceMode === 'serve') checks.push(check('signing_secret', 'Voice signing secret', 'ok', 'SENT_VOICE_SIGNING_SECRET is set, so the connections that Sent opens to /voice/ws are verified.'));
  checks.push(check('browser_call', 'Browser call', 'ok', 'A call from the browser works like a phone call. The caller says the account number and the mobile number on the account, then reads the code that arrives by text.'));
  if (config.sandbox) checks.push(check('sandbox', 'Sandbox mode', 'warn', 'SENT_SANDBOX is on. Sent accepts texts and does not deliver them.', 'Remove SENT_SANDBOX to deliver texts.'));
  return checks;
}

async function sentChecks(config: Config, sent: SentAccount | null | undefined): Promise<Check[]> {
  const live = Boolean(config.sentApiKey) && Boolean(sent);
  const skipped = (id: string, label: string) => check(id, label, 'skipped', NOT_CHECKED, 'Set SENT_DM_API_KEY.');
  const serving = config.voiceMode === 'serve';
  if (!live || !sent) {
    return [skipped('agent', 'Voice agent'), ...(serving ? [skipped('voice_connection', 'Voice connection')] : []), skipped('template_code', 'Code template'), skipped('template_link', 'Link template'), skipped('number', 'Voice number')];
  }
  const lookup = attempt(() => sent.getAgent(config.voiceAgentId));

  const agentCheck = async (): Promise<Check> => {
    if (!config.voiceAgentId) return check('agent', 'Voice agent', 'fail', 'SENT_VOICE_AGENT_ID is not set.', 'Run npm run setup:agent and copy the agent id into SENT_VOICE_AGENT_ID.');
    const found = await lookup;
    if (!found.ok) return check('agent', 'Voice agent', 'fail', found.message, SENT_FIX);
    const agent = found.value;
    if (!agent) return check('agent', 'Voice agent', 'fail', 'Sent has no voice agent with the id in SENT_VOICE_AGENT_ID.', 'Run npm run setup:agent and copy the new id into SENT_VOICE_AGENT_ID.');
    if (agent.sessionType !== 'text') return check('agent', 'Voice agent', 'fail', `The agent "${agent.name}" is a ${agent.sessionType || 'different'} session agent. This app serves text sessions.`, 'Run npm run setup:agent to create a text session agent.');
    if (!agent.transferTargets.includes(config.supportNumber)) {
      return check('agent', 'Voice agent', 'warn', `The agent "${agent.name}" cannot transfer to ${maskPhone(config.supportNumber)}, so a transfer to support fails.`, 'Run npm run setup:agent again, or add the support line as a transfer target in Sent.');
    }
    return check('agent', 'Voice agent', 'ok', `The agent "${agent.name}" is a text session agent and can transfer to ${maskPhone(config.supportNumber)}.`);
  };

  /** In serve mode Sent connects in, so the agent must carry the address of this deployment. */
  const connectionCheck = async (): Promise<Check> => {
    const found = await lookup;
    if (!found.ok) return check('voice_connection', 'Voice connection', 'fail', found.message, SENT_FIX);
    const agent = found.value;
    if (!agent) return check('voice_connection', 'Voice connection', 'fail', 'Sent has no voice agent with that id, so there is no address to check.', 'Run npm run setup:agent -- --websocket-url wss://YOUR-HOST/voice/ws.');
    const wanted = config.publicBaseUrl ? `${config.publicBaseUrl.replace(/^http/, 'ws')}${VOICE_PATH}` : null;
    if (!agent.websocketUrl) {
      return check('voice_connection', 'Voice connection', 'fail', 'The agent has no websocket address, so Sent does not call this app.', `Run npm run cli -- agent update --websocket-url ${wanted ?? 'wss://YOUR-HOST/voice/ws'}.`);
    }
    if (!wanted) return check('voice_connection', 'Voice connection', 'warn', 'Sent connects in to the address on the agent. PUBLIC_BASE_URL is not set, so it cannot be compared with this app.', 'Set PUBLIC_BASE_URL to the public address of this app.');
    if (agent.websocketUrl.replace(/\/+$/, '') !== wanted) {
      return check('voice_connection', 'Voice connection', 'warn', `Sent connects in to ${new URL(agent.websocketUrl).host}, and this app is at ${new URL(wanted).host}.`, `Run npm run cli -- agent update --websocket-url ${wanted}.`);
    }
    return check('voice_connection', 'Voice connection', 'ok', `Sent connects in to ${new URL(wanted).host} at ${VOICE_PATH}, which is this app.`);
  };

  const templateCheck = async (id: string, label: string, name: string): Promise<Check> => {
    const found = await attempt(() => sent.findTemplates(name));
    if (!found.ok) return check(id, label, 'fail', found.message, SENT_FIX);
    const template = found.value.find((candidate) => candidate.name === name);
    if (!template) return check(id, label, 'fail', `Sent has no template named ${name}.`, 'Run npm run setup:templates.');
    const status = template.status.toUpperCase();
    if (status === 'APPROVED') return check(id, label, 'ok', `The template ${name} is approved.`);
    if (status === 'REJECTED') return check(id, label, 'fail', `Sent rejected the template ${name}.`, 'Read the reason in the Sent dashboard, or set the template name in .env to an approved template.');
    return check(id, label, 'warn', `The template ${name} is ${status.toLowerCase()}, so texts with it fail until Sent approves it.`, 'Wait for the review, then check again.');
  };

  const numberCheck = async (): Promise<Check> => {
    const found = await attempt(() => sent.voiceNumbers());
    if (!found.ok) return check('number', 'Voice number', 'fail', found.message, SENT_FIX);
    const bound = found.value.filter((number) => number.agentId === config.voiceAgentId);
    if (bound.length === 0) return check('number', 'Voice number', 'fail', 'No voice number sends its calls to this agent, so no phone call reaches it.', 'Run npm run setup:number with one of your voice numbers.');
    return check('number', 'Voice number', 'ok', `${maskPhone(bound[0]?.number)} sends its calls to this agent.`);
  };

  return Promise.all([agentCheck(), ...(serving ? [connectionCheck()] : []), templateCheck('template_code', 'Code template', config.templates.verificationCode), templateCheck('template_link', 'Link template', config.templates.accountLink), numberCheck()]);
}

export async function checkReadiness(config: Config, sent: SentAccount | null | undefined, now: number): Promise<Readiness> {
  const sentSide = await sentChecks(config, sent);
  const checks = [...sentSide, ...localChecks(config)];
  const status = checks.some((entry) => entry.status === 'fail') ? 'fail' : checks.some((entry) => entry.status === 'warn') ? 'warn' : 'ok';
  return { status, checks, checkedAt: new Date(now).toISOString() };
}

// ---------------------------------------------------------------------------------------------
// Browser call

export interface WebCall {
  available: boolean;
  /** The voice number the page calls. It is the number of the business, never a customer's. */
  number: string | null;
  code: 'no_sent' | 'no_number' | 'callback_url' | 'sent_unreachable' | null;
  reason: string | null;
}

/** The bound number a browser call can use. A number with a callback URL fails with callback_timeout, so it is not chosen. */
export function pickLine(numbers: readonly NumberInfo[], agentId: string): { line: NumberInfo | null; callback: boolean } {
  const bound = numbers.filter((number) => number.agentId === agentId);
  const plain = bound.find((number) => !number.callbackUrl);
  if (plain) return { line: plain, callback: false };
  return { line: bound[0] ?? null, callback: bound.length > 0 };
}

async function findWebCall(config: Config, sent: SentAccount | null | undefined): Promise<WebCall> {
  if (!sent || !config.sentApiKey) return { available: false, number: null, code: 'no_sent', reason: 'The Sent API key is not set, so the page cannot place a call.' };
  const numbers = await attempt(() => sent.voiceNumbers());
  if (!numbers.ok) return { available: false, number: null, code: 'sent_unreachable', reason: numbers.message };
  const { line, callback } = pickLine(numbers.value, config.voiceAgentId);
  if (!line) return { available: false, number: null, code: 'no_number', reason: 'No voice number sends its calls to this agent. Run npm run setup:number with one of your voice numbers.' };
  if (callback) {
    return {
      available: false,
      number: line.number,
      code: 'callback_url',
      reason: `The number ${maskPhone(line.number)} has a callback URL. Sent asks that address what to do with a call from the browser, and the call fails with callback_timeout when it does not answer in time. Bind a number without a callback URL.`,
    };
  }
  return { available: true, number: line.number, code: null, reason: null };
}

// ---------------------------------------------------------------------------------------------
// The router

/** `page` is a public page that a customer opens from a text. It needs no sign in and answers on any host name. */
type Access = 'public' | 'admin' | 'webhook' | 'page';

/** The addresses of the bill page: the help folder plus the path of the bill link, and a short name for it. */
export const BILL_PAGE_PATHS: ReadonlySet<string> = new Set([`/help${LINK_KINDS.bill.path}`, '/help/bill']);

/** A page of HTML. It is never cached, never sends the address of the page on, and is kept out of search results. */
function htmlPage(markup: string, status = 200): Response {
  return new Response(markup, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' },
  });
}

interface Route {
  method: 'GET' | 'POST';
  pattern: RegExp;
  access: Access;
  run(request: Request, match: RegExpMatchArray, info: RequestInfo): Promise<Response> | Response;
}

function statusFor(error: MessengerError): number {
  if (error.kind === 'rate_limit') return 429;
  if (error.kind === 'unavailable') return 503;
  return 502;
}

export function createApi(deps: ApiDeps): Api {
  const { services } = deps;
  const { config, store, clock } = services;
  const auth = new AdminAuth({ password: config.adminPassword, sessionSecret: config.sessionSecret, trustProxy: config.trustProxy, clock });
  const tokenRate = new WindowCounter(TOKEN_LIMIT, TOKEN_WINDOW_MS, clock);
  let readiness: { at: number; value: Readiness } | null = null;

  const address = (request: Request, info: RequestInfo) => clientAddress(request.headers, info.remoteAddress, config.trustProxy);

  async function webhook(request: Request): Promise<Response> {
    if (!config.webhookSecret) return failure(503, 'WEBHOOK_SECRET is not set, so webhooks cannot be verified.', 'webhook_not_configured');
    const raw = await readBytes(request);
    const headers = readWebhookHeaders(request.headers);
    if (!headers.eventId || !verifyWebhook(raw, headers, config.webhookSecret, clock() / 1000)) return failure(401, 'The webhook signature is not valid.', 'bad_signature');

    let event: unknown;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return failure(400, 'The webhook body is not valid JSON.', 'bad_json');
    }
    if (!isObject(event)) return failure(400, 'The webhook body must be a JSON object.', 'bad_json');
    if (!(await store.claimWebhookEvent(headers.eventId, clock()))) return json({ received: true, duplicate: true });

    try {
      const name = typeof event.event === 'string' ? event.event : '';
      const payload = isObject(event.payload) ? event.payload : {};
      if (name.startsWith('message.') && name !== 'message.received') {
        const messageId = typeof payload.message_id === 'string' ? payload.message_id : '';
        const status = (typeof payload.message_status === 'string' && payload.message_status ? payload.message_status : name.slice('message.'.length)).toLowerCase();
        const price = typeof payload.price === 'number' && Number.isFinite(payload.price) ? payload.price : null;
        const reasonText = typeof payload.reason === 'string' && payload.reason ? payload.reason : null;
        const reasonCode = typeof payload.reason_code === 'string' && payload.reason_code ? payload.reason_code : null;
        const reason = reasonText && reasonCode ? `${reasonCode}: ${reasonText}` : reasonText;
        if (messageId && !(await store.recordTextStatus(messageId, status, price, reason))) services.log.warn('A webhook status has no matching text.');
      }
    } catch (error) {
      await store.releaseWebhookEvent(headers.eventId);
      throw error;
    }
    return json({ received: true });
  }

  /**
   * The bill that a text links to. The token in the address is the only input, and it is never echoed. A token that is
   * expired, altered or for a customer who is not active all get the same page, so the answer tells a visitor nothing about why.
   */
  async function billPage(request: Request): Promise<Response> {
    const token = new URL(request.url).searchParams.get('t') ?? '';
    const verified = verifyBillToken(token, config.linkSecret, clock());
    const customer = verified ? await store.getCustomer(verified.customerId) : null;
    if (!customer) return htmlPage(renderExpiredPage(), 410);
    return htmlPage(renderBillPage({ bill: sampleBill(customer, clock()), ttlMinutes: config.linkTtlMinutes }));
  }

  async function login(request: Request, _match: RegExpMatchArray, info: RequestInfo): Promise<Response> {
    const body = await readJson(request);
    const result = await auth.login(request, info.remoteAddress, typeof body.password === 'string' ? body.password : '');
    if (!result.ok) return failure(result.status, result.error, result.code, result.retryAfter ? { 'retry-after': String(result.retryAfter) } : {});
    return json({ ok: true }, 200, result.cookie ? { 'set-cookie': result.cookie } : {});
  }

  async function readinessReport(request: Request): Promise<Response> {
    const refresh = ['1', 'true'].includes(new URL(request.url).searchParams.get('refresh') ?? '');
    const now = clock();
    if (!refresh && readiness && now - readiness.at < READINESS_TTL_MS) return json(readiness.value);
    const value = await checkReadiness(config, deps.sent, now);
    readiness = { at: now, value };
    return json(value);
  }

  /** Reads the statuses of recent texts first, when the host has no timer, and never waits longer than the cap. */
  async function refreshFirst(): Promise<void> {
    if (!deps.refreshStatuses) return;
    const cap = Promise.withResolvers<void>();
    const timer = setTimeout(cap.resolve, deps.refreshCapMs ?? REFRESH_CAP_MS);
    try {
      await Promise.race([deps.refreshStatuses().catch(() => undefined), cap.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function callList(request: Request): Promise<Response> {
    await refreshFirst();
    const params = new URL(request.url).searchParams;
    const whole = (name: string, fallback: number, max: number) => {
      const value = Number(params.get(name) ?? fallback);
      return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
    };
    const limit = Math.max(1, whole('limit', DEFAULT_CALL_LIMIT, MAX_CALL_LIMIT));
    return json((await store.listCalls({ limit, offset: whole('offset', 0, 1_000_000) })).map(callView));
  }

  async function callDetail(_request: Request, match: RegExpMatchArray): Promise<Response> {
    await refreshFirst();
    const call = await store.getCall(decodeSegment(match[1]));
    if (!call) return failure(404, 'That call was not found.', 'not_found');
    return json({ ...callView(call), events: call.events.map(eventView), texts: call.texts.map(textView) });
  }

  async function refreshText(_request: Request, match: RegExpMatchArray): Promise<Response> {
    const text = await store.getText(Number(match[1]));
    if (!text) return failure(404, 'That text was not found.', 'not_found');
    if (text.messageId === null) return failure(409, 'Sent has not given this text a message id, so there is no status to read.', 'no_message_id');
    const status = await services.messenger.textStatus(text.messageId);
    await store.recordTextStatus(text.messageId, status.status, status.price, status.reason);
    const updated = await store.getText(text.id);
    return json(updated ? textView(updated) : textView(text));
  }

  async function mintToken(request: Request, _match: RegExpMatchArray, info: RequestInfo): Promise<Response> {
    const key = address(request, info);
    if (tokenRate.blocked(key)) return failure(429, 'Too many call tokens were requested. Try again in a minute.', 'rate_limited', { 'retry-after': String(tokenRate.retryAfterSeconds(key)) });
    tokenRate.record(key);
    const line = await findWebCall(config, deps.sent);
    if (!line.available || !line.number || !deps.sent) return failure(409, line.reason ?? 'A browser call is not available.', line.code ?? 'unavailable');
    const minted = await deps.sent.mintVoiceToken({ identity: `browser-${randomBytes(8).toString('hex')}`, number: line.number, ttlSeconds: TOKEN_SECONDS });
    return new Response(minted.token, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }

  const routes: Route[] = [
    { method: 'GET', pattern: /^\/healthz$/, access: 'public', run: () => json({ ok: true }) },
    { method: 'GET', pattern: /^\/help\/bill(?:ing)?$/, access: 'page', run: (request) => billPage(request) },
    { method: 'POST', pattern: /^\/webhooks\/sent$/, access: 'webhook', run: (request) => webhook(request) },
    { method: 'GET', pattern: /^\/api\/config$/, access: 'public', run: () => json({ businessName: config.businessName, sandbox: config.sandbox }) },
    { method: 'GET', pattern: /^\/api\/session$/, access: 'public', run: (request) => json({ required: auth.required, signedIn: auth.isSignedIn(request.headers.get('cookie')) }) },
    { method: 'POST', pattern: /^\/api\/login$/, access: 'public', run: login },
    { method: 'POST', pattern: /^\/api\/logout$/, access: 'public', run: (request) => {
        auth.revoke(request.headers.get('cookie'));
        return json({ ok: true }, 200, auth.required ? { 'set-cookie': auth.logoutCookie(request) } : {});
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/admin\/summary$/,
      access: 'admin',
      run: async () => {
        const summary = await store.summary(clock());
        return json({
          callsToday: summary.callsLast24h,
          calls: summary.calls,
          activeCalls: summary.activeCalls,
          verified: summary.codesVerified,
          transferred: summary.transferred,
          flagged: summary.flagged,
          codesSent: summary.codesSent,
          linksSent: summary.linksSent,
          textsDelivered: summary.textsDelivered,
          textsFailed: summary.textsFailed,
        });
      },
    },
    { method: 'GET', pattern: /^\/api\/admin\/calls$/, access: 'admin', run: callList },
    { method: 'GET', pattern: /^\/api\/admin\/calls\/([^/]+)$/, access: 'admin', run: callDetail },
    { method: 'GET', pattern: /^\/api\/admin\/readiness$/, access: 'admin', run: (request) => readinessReport(request) },
    { method: 'GET', pattern: /^\/api\/admin\/web-call$/, access: 'admin', run: async () => json(await findWebCall(config, deps.sent)) },
    { method: 'POST', pattern: /^\/api\/admin\/web-call\/token$/, access: 'admin', run: mintToken },
    { method: 'POST', pattern: /^\/api\/admin\/texts\/(\d{1,12})\/refresh$/, access: 'admin', run: refreshText },
  ];

  async function route(request: Request, info: RequestInfo): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    const matches = routes.map((candidate) => ({ candidate, match: candidate.pattern.exec(path) })).filter((entry) => entry.match !== null);
    if (matches.length === 0) return failure(404, 'Not found.', 'not_found');
    const hit = matches.find((entry) => entry.candidate.method === request.method);
    if (!hit?.match) return failure(405, 'That method is not allowed here.', 'method_not_allowed', { allow: matches.map((entry) => entry.candidate.method).join(', ') });

    const { candidate, match } = hit;
    // Without a password the dashboard is open, so it answers only to a loopback name. A page that rebinds its own host name to this machine is refused.
    if (!auth.required && (candidate.access === 'public' || candidate.access === 'admin') && path !== '/healthz' && !isLoopbackRequest(request, config.trustProxy)) {
      return failure(403, 'This dashboard has no password, so it answers only on a loopback address such as localhost. Set ADMIN_PASSWORD to use another host name.', 'bad_host');
    }
    if (request.method !== 'GET' && candidate.access !== 'webhook' && !sameOrigin(request, config.trustProxy)) {
      return failure(403, 'This request came from another site and was refused.', 'bad_origin');
    }
    if (candidate.access === 'admin' && !auth.isSignedIn(request.headers.get('cookie'))) return failure(401, 'Sign in to continue.', 'unauthorized');
    return candidate.run(request, match, info);
  }

  return {
    async handle(request, info = {}) {
      try {
        return await route(request, info);
      } catch (error) {
        if (error instanceof ApiError) return failure(error.status, error.message, error.code, error.headers);
        if (error instanceof MessengerError) {
          services.log.warn(`Sent refused a dashboard request (${error.kind}).`);
          return failure(statusFor(error), error.message, `sent_${error.kind}`);
        }
        services.log.warn(`A request failed: ${error instanceof Error ? error.name : 'unknown error'}.`);
        return failure(500, 'Something went wrong on the server. Check the server log.', 'internal');
      }
    },
  };
}

function decodeSegment(value: string | undefined): string {
  try {
    return decodeURIComponent(value ?? '');
  } catch {
    return value ?? '';
  }
}
