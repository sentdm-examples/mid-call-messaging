/** Helpers for the tests of the HTTP side: a router harness with a fake Sent account, and request builders. */
import { createApi, type Api, type SentAccount } from '../src/api';
import type { AgentInfo, NumberInfo, TemplateInfo, VoiceTokenInfo } from '../src/messenger';
import { signedHeaders } from '../scripts/sign';
import { createHarness, ELENA, type Harness } from './helpers';

export const ADMIN_PASSWORD = 'correct-horse-battery';
/** A fictional signing secret. It is base64 text, so the key is the decoded bytes. */
export const WEBHOOK_SECRET = `whsec_${Buffer.from('a-test-only-signing-key-0123456789').toString('base64')}`;
export const ORIGIN = 'http://localhost:8080';
export const VOICE_NUMBER = '+14155550199';

/** A Sent account that answers from memory and counts how often it was asked. */
export class FakeSent implements SentAccount {
  calls = 0;
  agent: AgentInfo | undefined;
  templates: TemplateInfo[] = [
    { id: 'tpl_1', name: 'verification_code', status: 'APPROVED', createdAt: 0 },
    { id: 'tpl_2', name: 'account_link', status: 'APPROVED', createdAt: 0 },
  ];
  numbers: NumberInfo[] = [];
  failWith: Error | null = null;
  readonly minted: { identity: string; number: string; ttlSeconds: number }[] = [];

  constructor(agentId: string, supportNumber: string) {
    this.agent = { id: agentId, name: 'Brightline help desk', sessionType: 'text', tools: ['hangup', 'transfer'], transferTargets: [supportNumber], fallback: supportNumber, websocketUrl: null, voice: 'emma', language: 'en-US', maxCallSeconds: 900, maxConcurrentCalls: 5, signingSecret: null };
    this.numbers = [{ number: VOICE_NUMBER, status: 'ACTIVE', agentId, routesTo: 'agent', callbackUrl: null }];
  }

  private touch(): void {
    this.calls++;
    if (this.failWith) throw this.failWith;
  }

  async getAgent(id: string): Promise<AgentInfo | undefined> {
    this.touch();
    return this.agent?.id === id ? this.agent : undefined;
  }

  async findTemplates(name: string): Promise<TemplateInfo[]> {
    this.touch();
    return this.templates.filter((template) => template.name === name);
  }

  async voiceNumbers(): Promise<NumberInfo[]> {
    this.touch();
    return this.numbers;
  }

  async mintVoiceToken(input: { identity: string; number: string; ttlSeconds: number }): Promise<VoiceTokenInfo> {
    this.touch();
    this.minted.push(input);
    return { token: `vt_test_${this.minted.length}`, identity: input.identity, number: input.number, expiresAt: null };
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  /** A raw body, sent as is. */
  raw?: string;
  headers?: Record<string, string>;
  cookie?: string;
  /** Sets the Origin header. Pass null to send none. The default is the address of the app on POST. */
  origin?: string | null;
  remote?: string;
}

export interface WebHarness extends Harness {
  api: Api;
  sent: FakeSent;
  call(path: string, options?: RequestOptions): Promise<Response>;
  /** Signs in and returns the cookie to send. */
  signIn(remote?: string): Promise<string>;
  /** Posts a signed webhook. Returns the response. */
  webhook(event: Record<string, unknown>, options?: { id?: string; at?: number; secret?: string; raw?: string }): Promise<Response>;
}

export async function webHarness(env: Record<string, string> = {}, script: Parameters<typeof createHarness>[0] = {}): Promise<WebHarness> {
  const harness = await createHarness({ ...script, env: { ADMIN_PASSWORD, WEBHOOK_SECRET, ...env } });
  const sent = new FakeSent(harness.config.voiceAgentId, harness.config.supportNumber);
  const api = createApi({ services: harness.services, sent });

  const call = (path: string, options: RequestOptions = {}) => {
    const method = options.method ?? 'GET';
    const headers = new Headers({ host: new URL(ORIGIN).host, ...options.headers });
    if (options.cookie) headers.set('cookie', options.cookie);
    const origin = options.origin === undefined ? (method === 'GET' ? null : ORIGIN) : options.origin;
    if (origin) headers.set('origin', origin);
    const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    if (body !== undefined) headers.set('content-type', 'application/json');
    return api.handle(new Request(`${ORIGIN}${path}`, { method, headers, ...(body !== undefined && { body }) }), { remoteAddress: options.remote ?? '203.0.113.9' });
  };

  const signIn = async (remote?: string) => {
    const response = await call('/api/login', { method: 'POST', body: { password: ADMIN_PASSWORD }, ...(remote && { remote }) });
    const cookie = response.headers.get('set-cookie');
    if (response.status !== 200 || !cookie) throw new Error(`The sign in failed with ${response.status}`);
    return cookie.split(';')[0] as string;
  };

  const webhook = (event: Record<string, unknown>, options: { id?: string; at?: number; secret?: string; raw?: string } = {}) => {
    const raw = options.raw ?? JSON.stringify(event);
    const headers = signedHeaders(options.secret ?? WEBHOOK_SECRET, raw, options.at ?? Math.floor(harness.clock.time / 1000), options.id);
    return api.handle(new Request(`${ORIGIN}/webhooks/sent`, { method: 'POST', headers, body: raw }), { remoteAddress: '198.51.100.7' });
  };

  return { ...harness, api, sent, call, signIn, webhook };
}

/** The event Sent posts when the status of a message changes. */
export const messageEvent = (messageId: string, status: string, extra: Record<string, unknown> = {}) => ({
  field: 'message',
  event: `message.${status.toLowerCase()}`,
  timestamp: '2026-12-10T12:00:00.000Z',
  payload: { message_id: messageId, message_status: status.toUpperCase(), channel: 'sms', ...extra },
});

/** Records a finished call with a code text and a link text, as the agent would have, and returns the ids. */
export async function recordCall(h: Harness, options: { callId?: string; messageIds?: [string, string] } = {}): Promise<{ callId: string; textIds: [number, number]; messageIds: [string, string] }> {
  const callId = options.callId ?? 'call_dash_1';
  const messageIds = options.messageIds ?? ['msg_code_1', 'msg_link_1'];
  const now = h.clock.now();
  await h.store.startCall({ id: callId, sessionId: 'sess_dash_1', callerMasked: '+1415***0111' }, now);
  await h.store.setCallCustomer(callId, ELENA.id);
  await h.store.addEvent(callId, 'call_started', { callerId: 'present' }, now);
  await h.store.addEvent(callId, 'identified', { by: 'caller_id' }, now + 1000);
  await h.store.setCallState(callId, 'verified');
  const code = await h.store.beginText({ callId, kind: 'code', linkKind: null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: `${callId}:code:1` }, now);
  await h.store.finishText(`${callId}:code:1`, { status: 'accepted', messageId: messageIds[0] });
  const link = await h.store.beginText({ callId, kind: 'link', linkKind: 'bill', toMasked: '+1415***0111', template: 'account_link', idempotencyKey: `${callId}:link:bill:1` }, now);
  await h.store.finishText(`${callId}:link:bill:1`, { status: 'accepted', messageId: messageIds[1] });
  await h.store.endCall(callId, 'caller_hangup', now + 60_000);
  return { callId, textIds: [code.id, link.id], messageIds };
}
