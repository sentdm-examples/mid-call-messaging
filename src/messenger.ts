/**
 * The only file that imports the Sent SDK.
 *
 * `SentMessenger` sends the two texts of a call and reads their delivery status. `SentAdmin` holds
 * the account calls the CLI and the dashboard need: voice agents, numbers, call tokens, webhooks and
 * templates.
 */
import { randomUUID } from 'node:crypto';
import SentDm from '@sentdm/sentdm';
import {
  type Messenger,
  MessengerError,
  type MessengerErrorKind,
  type TextAccepted,
  type TextRequest,
  type TextStatus,
} from './messenger-types';

export interface SentOptions {
  apiKey: string;
  /** Overrides the Sent address. The mock Sent in `scripts/mock-sent.ts` uses it. */
  baseURL?: string;
  /** Sent validates the request and changes nothing. */
  sandbox?: boolean;
  /** Per request timeout. The messenger defaults to 8 seconds, the admin client to 15. */
  timeoutMs?: number;
  /** The SDK retries a failed request this many times with the same idempotency key. The default is 1. */
  maxRetries?: number;
}

const SEND_TIMEOUT_MS = 8_000;
const ADMIN_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 1;
const MAX_LIST = 2_000;
const PAGE_SIZE = 100;

function createClient(options: SentOptions, timeoutMs: number): SentDm {
  return new SentDm({
    apiKey: options.apiKey,
    timeout: options.timeoutMs ?? timeoutMs,
    maxRetries: options.maxRetries ?? DEFAULT_RETRIES,
    ...(options.baseURL && { baseURL: options.baseURL }),
  });
}

/** `+14155550123` becomes `+1415***0123`. Sent can echo a number in an error message. */
function maskNumbers(text: string): string {
  return text.replace(/\+\d{8,15}/g, (number) => `${number.slice(0, 5)}***${number.slice(-4)}`);
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: Record<string, string[]> };
}

type ErrorContext = 'send' | 'read' | 'admin';

const BASE_MESSAGE: Record<MessengerErrorKind, string> = {
  auth: 'Sent refused the credentials or the account may not do this',
  rate_limit: 'Sent is rate limiting requests',
  rejected: 'Sent rejected the request',
  template_missing: 'The text template is missing or not approved',
  unavailable: 'Sent could not be reached or did not answer in time',
  unknown: 'Sent returned an unexpected answer',
};

function failure(kind: MessengerErrorKind, ambiguous: boolean, code: string | null, detail?: string): MessengerError {
  const text = detail ? maskNumbers(detail) : '';
  const message = text ? `${BASE_MESSAGE[kind]}: ${text}` : BASE_MESSAGE[kind];
  return new MessengerError(kind, message, { code, ambiguous });
}

/**
 * Turns anything the SDK throws into a `MessengerError`.
 *
 * `ambiguous` is true when the request may have reached Sent: a timeout, a lost connection, a 5xx,
 * and an idempotent request that Sent is still working on. A retry must then reuse the key.
 */
export function toMessengerError(err: unknown, context: ErrorContext = 'admin'): MessengerError {
  if (err instanceof MessengerError) return err;
  if (err instanceof SentDm.APIUserAbortError) return failure('unknown', true, 'aborted', 'the request was aborted');
  if (err instanceof SentDm.APIConnectionTimeoutError) return failure('unavailable', true, 'timeout', 'the request timed out');
  if (err instanceof SentDm.APIConnectionError) return failure('unavailable', true, 'connection', 'the connection failed');
  if (err instanceof SentDm.APIError) {
    const body = (err.error ?? {}) as ErrorBody;
    const code = body.error?.code ?? null;
    const firstDetail = Object.values(body.error?.details ?? {})[0]?.[0];
    const detail = [body.error?.message, firstDetail].filter(Boolean).join(': ') || undefined;
    const status = err.status ?? 0;
    if (status >= 500 || status === 408) return failure('unavailable', true, code, detail);
    if (status === 401 || status === 403) return failure('auth', false, code, detail);
    if (status === 429) return failure('rate_limit', false, code, detail);
    if (status === 409 && code === 'CONFLICT_001') return failure('unavailable', true, code, detail);
    if (context === 'send' && (status === 404 || code === 'BUSINESS_005' || code === 'BUSINESS_012')) {
      return failure('template_missing', false, code, detail);
    }
    if (status >= 400) return failure('rejected', false, code, detail);
  }
  return failure('unknown', context === 'send', null, err instanceof Error ? err.name : undefined);
}

function reasonOf(message: { reason?: string | null; reason_code?: string | null; events?: Array<{ reason?: string | null; reason_code?: string | null }> | null } | null | undefined): string | null {
  if (!message) return null;
  const found = message.reason ? message : message.events?.find((event) => event.reason);
  if (!found?.reason) return null;
  return found.reason_code ? `${found.reason_code}: ${found.reason}` : found.reason;
}

/** Sends the verification code and the link as template messages. */
export class SentMessenger implements Messenger {
  private readonly client: SentDm;
  private readonly sandbox: boolean;

  constructor(options: SentOptions) {
    this.client = createClient(options, SEND_TIMEOUT_MS);
    this.sandbox = options.sandbox === true;
  }

  async sendText(request: TextRequest): Promise<TextAccepted> {
    try {
      const response = await this.client.messages.send({
        to: [request.to],
        template: { name: request.template, parameters: request.parameters },
        'Idempotency-Key': request.idempotencyKey,
        ...(this.sandbox && { sandbox: true }),
      });
      const messageId = response.data?.recipients?.[0]?.message_id;
      if (!messageId) {
        throw failure('unknown', true, null, 'Sent accepted the request without a message id');
      }
      return { messageId };
    } catch (err) {
      throw toMessengerError(err, 'send');
    }
  }

  async textStatus(messageId: string): Promise<TextStatus> {
    try {
      const message = (await this.client.messages.retrieveStatus(messageId)).data;
      return {
        status: message?.status?.trim().toLowerCase() || 'unknown',
        price: typeof message?.price === 'number' ? message.price : null,
        reason: reasonOf(message),
      };
    } catch (err) {
      throw toMessengerError(err, 'read');
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Account administration

export interface AgentSpec {
  name: string;
  /** The number the agent may transfer to and the fallback number. Without it the agent can only hang up. */
  supportNumber?: string | null;
  voice?: string;
  language?: string;
  greeting?: string | null;
  maxCallSeconds?: number;
  maxConcurrentCalls?: number;
  /** A `wss://` address Sent connects to for each call. Undefined leaves it out (create) or alone (update). Null clears it on update, so that the app connects in. */
  websocketUrl?: string | null;
}

export interface AgentInfo {
  id: string;
  name: string;
  sessionType: string;
  tools: string[];
  transferTargets: string[];
  fallback: string | null;
  websocketUrl: string | null;
  voice: string | null;
  language: string | null;
  maxCallSeconds: number | null;
  maxConcurrentCalls: number | null;
  /** Present on create and on rotate only. Sent never shows it again. */
  signingSecret: string | null;
}

export interface NumberInfo {
  number: string;
  status: string;
  agentId: string | null;
  routesTo: string | null;
  callbackUrl: string | null;
}

export interface VoiceTokenInfo {
  token: string;
  identity: string;
  number: string;
  expiresAt: string | null;
}

export interface WebhookInfo {
  id: string;
  name: string;
  endpointUrl: string;
  eventTypes: string[];
  active: boolean;
}

export interface TemplateInfo {
  id: string;
  name: string;
  status: string;
  createdAt: number;
}


/** A file in `templates/`: the template as `POST /v3/templates` takes it. */
export interface TemplateFile {
  name: string;
  category: 'UTILITY' | 'AUTHENTICATION' | 'MARKETING';
  language: string;
  definition: SentDm.Templates.TemplateDefinition;
}

type SdkAgent = SentDm.Voice.VoiceAgent;
type SdkNumber = SentDm.Channels.Voice.VoiceNumber;
type SdkWebhook = SentDm.Webhooks.WebhookResponse;
type SdkTemplate = SentDm.Templates.Template;

function agentInfo(agent: SdkAgent): AgentInfo {
  return {
    id: agent.id ?? '',
    name: agent.name ?? '',
    sessionType: agent.session_type ?? '',
    tools: agent.tools ?? [],
    transferTargets: (agent.transfer_targets ?? []).filter((party) => party.kind === 'number' && party.value).map((party) => party.value as string),
    fallback: agent.fallback?.value ?? null,
    websocketUrl: agent.websocket_url ?? null,
    voice: agent.speech?.voice ?? null,
    language: agent.speech?.language ?? null,
    maxCallSeconds: agent.limits?.max_call_seconds ?? null,
    maxConcurrentCalls: agent.limits?.max_concurrent_calls ?? null,
    signingSecret: agent.signing_secret ?? null,
  };
}

function numberInfo(number: SdkNumber): NumberInfo {
  return {
    number: number.number ?? '',
    status: (number.status ?? '').toUpperCase(),
    agentId: number.agent_id ?? null,
    routesTo: number.routes_to ?? null,
    callbackUrl: number.callback_url ?? null,
  };
}

function webhookInfo(hook: SdkWebhook): WebhookInfo {
  return {
    id: hook.id ?? '',
    name: hook.display_name ?? '',
    endpointUrl: hook.endpoint_url ?? '',
    eventTypes: hook.event_types ?? [],
    active: hook.is_active !== false,
  };
}

function templateInfo(template: SdkTemplate): TemplateInfo {
  const created = template.created_at ? Date.parse(template.created_at) : 0;
  return {
    id: template.id ?? '',
    name: template.name ?? '',
    status: (template.status ?? '').toUpperCase(),
    createdAt: Number.isFinite(created) ? created : 0,
  };
}

/** The agent record: a text agent that Sent speaks for and that connects in, so no `websocket_url`. */
function agentBody(spec: AgentSpec) {
  const support = spec.supportNumber ? [{ kind: 'number', value: spec.supportNumber }] : [];
  return {
    name: spec.name,
    session_type: 'text',
    speech: { setting: 'standard', voice: spec.voice ?? 'emma', language: spec.language ?? 'en-US' },
    tools: support.length > 0 ? ['hangup', 'transfer'] : ['hangup'],
    limits: { max_call_seconds: spec.maxCallSeconds ?? 900, max_concurrent_calls: spec.maxConcurrentCalls ?? 5 },
    transfer_targets: support.length > 0 ? support : null,
    fallback: support[0] ?? null,
    greeting: spec.greeting ?? null,
    ...(spec.websocketUrl && { websocket_url: spec.websocketUrl }),
  };
}

export class SentAdmin {
  private readonly client: SentDm;
  private readonly sandbox: boolean;

  constructor(options: SentOptions) {
    this.client = createClient(options, ADMIN_TIMEOUT_MS);
    this.sandbox = options.sandbox === true;
  }

  private get write(): { sandbox?: true } {
    return this.sandbox ? { sandbox: true } : {};
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (err) {
      throw toMessengerError(err, 'admin');
    }
  }

  async accountName(): Promise<string> {
    return this.run(async () => (await this.client.me.retrieve()).data?.name || 'your account');
  }

  // Voice agents

  async listAgents(): Promise<AgentInfo[]> {
    return this.run(async () => {
      const found: AgentInfo[] = [];
      for await (const agent of this.client.voice.agents.list({ page_size: PAGE_SIZE })) {
        found.push(agentInfo(agent));
        if (found.length >= MAX_LIST) break;
      }
      return found;
    });
  }

  /** The agent, or undefined when the account has no agent with that id. */
  async getAgent(id: string): Promise<AgentInfo | undefined> {
    try {
      const data = (await this.client.voice.agents.retrieve(id)).data;
      return data ? agentInfo(data) : undefined;
    } catch (err) {
      if (err instanceof SentDm.NotFoundError) return undefined;
      throw toMessengerError(err, 'admin');
    }
  }

  async createAgent(spec: AgentSpec, idempotencyKey: string = randomUUID()): Promise<AgentInfo> {
    return this.run(async () => {
      const data = (await this.client.voice.agents.create({ ...agentBody(spec), 'Idempotency-Key': idempotencyKey, ...this.write })).data;
      if (!data) throw failure('unknown', true, null, 'Sent returned no agent');
      return agentInfo(data);
    });
  }

  /**
   * Rewrites the agent from the spec. `websocketUrl` undefined leaves the connection mode alone, a `wss://` address makes
   * Sent connect in to the app, and null makes the app connect out to Sent.
   */
  async updateAgent(id: string, spec: AgentSpec): Promise<AgentInfo> {
    const body = agentBody(spec);
    return this.run(async () => {
      const data = (await this.client.voice.agents.update(id, { ...body, ...(spec.websocketUrl === null && { websocket_url: null }), ...this.write })).data;
      if (!data) throw failure('unknown', false, null, 'Sent returned no agent');
      return agentInfo(data);
    });
  }

  async deleteAgent(id: string): Promise<void> {
    await this.run(() => this.client.voice.agents.delete(id, { ...this.write }));
  }

  /** The new signing secret. Sent shows it only here. */
  async rotateAgentSecret(id: string): Promise<string> {
    return this.run(async () => {
      const secret = (await this.client.voice.agents.rotateSecret(id, { ...this.write })).data?.signing_secret;
      if (!secret) throw failure('unknown', false, null, 'Sent returned no signing secret');
      return secret;
    });
  }

  // Voice numbers

  async voiceNumbers(): Promise<NumberInfo[]> {
    return this.run(async () => ((await this.client.channels.voice.list()).data ?? []).map(numberInfo));
  }

  /** Sends the number's calls to the agent. Turns calls on for the number when it has none yet. */
  async bindNumber(number: string, agentId: string): Promise<NumberInfo> {
    return this.run(async () => {
      try {
        const data = (await this.client.channels.voice.update(number, { agent_id: agentId, ...this.write })).data;
        if (!data) throw failure('unknown', false, null, 'Sent returned no number');
        return numberInfo(data);
      } catch (err) {
        if (!(err instanceof SentDm.NotFoundError)) throw err;
      }
      const created = (await this.client.channels.voice.create({ number, agent_id: agentId, 'Idempotency-Key': randomUUID(), ...this.write })).data;
      if (!created) throw failure('unknown', false, null, 'Sent returned no number');
      return numberInfo(created);
    });
  }

  async unbindNumber(number: string): Promise<NumberInfo> {
    return this.run(async () => {
      const data = (await this.client.channels.voice.update(number, { agent_id: null, ...this.write })).data;
      if (!data) throw failure('unknown', false, null, 'Sent returned no number');
      return numberInfo(data);
    });
  }

  /** A short lived token that lets a browser place a call as the number. */
  async mintVoiceToken(input: { identity: string; number: string; ttlSeconds: number }): Promise<VoiceTokenInfo> {
    return this.run(async () => {
      const data = (await this.client.voice.tokens.create({ identity: input.identity, number: input.number, ttl: input.ttlSeconds, 'Idempotency-Key': randomUUID(), ...this.write })).data;
      if (!data?.token) throw failure('unknown', false, null, 'Sent returned no voice token');
      return { token: data.token, identity: data.identity ?? input.identity, number: data.number ?? input.number, expiresAt: data.expires_at ?? null };
    });
  }

  // Webhooks

  async listWebhooks(): Promise<WebhookInfo[]> {
    return this.run(async () => {
      const found: WebhookInfo[] = [];
      for await (const hook of this.client.webhooks.list({ page_size: PAGE_SIZE })) {
        found.push(webhookInfo(hook));
        if (found.length >= MAX_LIST) break;
      }
      return found;
    });
  }

  /** Registers an endpoint. The signing secret is in the answer only. */
  async createWebhook(input: { name: string; url: string; eventTypes: string[] }): Promise<{ webhook: WebhookInfo; secret: string }> {
    return this.run(async () => {
      const data = (await this.client.webhooks.create({ display_name: input.name, endpoint_url: input.url, event_types: input.eventTypes, 'Idempotency-Key': randomUUID(), ...this.write })).data;
      if (!data?.signing_secret) throw failure('unknown', false, null, 'Sent returned no signing secret');
      return { webhook: webhookInfo(data), secret: data.signing_secret };
    });
  }

  async testWebhook(id: string, eventType: string): Promise<{ ok: boolean; message: string }> {
    return this.run(async () => {
      const data = (await this.client.webhooks.test(id, { event_type: eventType, ...this.write })).data;
      return { ok: data?.success === true, message: data?.message ?? '' };
    });
  }

  // Templates

  /** Every template with exactly this name. Sent lets several share one name. */
  async findTemplates(name: string): Promise<TemplateInfo[]> {
    return this.run(async () => {
      const found: TemplateInfo[] = [];
      let seen = 0;
      for await (const template of this.client.templates.list({ page_size: PAGE_SIZE, search: name })) {
        if (template.name === name && template.id) found.push(templateInfo(template));
        if (++seen >= MAX_LIST) break;
      }
      return found;
    });
  }

  /**
   * Saves the template as a draft. The idempotency key matters: the SDK retries a create that timed
   * out, and without a key each retry made another template. A call without a key gets a fresh one,
   * which still covers the SDK's own retries of that call.
   */
  async createTemplate(file: TemplateFile, idempotencyKey: string = randomUUID()): Promise<TemplateInfo> {
    return this.run(async () => {
      const data = (
        await this.client.templates.create({
          name: file.name,
          category: file.category,
          language: file.language,
          definition: file.definition,
          submit_for_review: false,
          'Idempotency-Key': idempotencyKey,
          ...this.write,
        })
      ).data;
      if (!data?.id) throw failure('unknown', true, null, 'Sent returned no template');
      const created = templateInfo(data);
      if (created.name === file.name) return created;
      // Sent derives the display name from the content, so the name is set in a second step.
      const renamed = (await this.client.templates.update(created.id, { name: file.name, 'Idempotency-Key': `${idempotencyKey}-name`, ...this.write })).data;
      return renamed ? templateInfo(renamed) : { ...created, name: file.name };
    });
  }

  /** Submits a draft for review and answers with the new status. */
  async submitTemplate(id: string, file: TemplateFile): Promise<TemplateInfo> {
    return this.run(async () => {
      const data = (
        await this.client.templates.update(id, {
          name: file.name,
          category: file.category,
          language: file.language,
          definition: file.definition,
          submit_for_review: true,
          'Idempotency-Key': randomUUID(),
          ...this.write,
        })
      ).data;
      if (!data) throw failure('unknown', false, null, 'Sent returned no template');
      return templateInfo(data);
    });
  }

  async deleteTemplate(id: string): Promise<void> {
    await this.run(() => this.client.templates.delete(id, { ...this.write }));
  }
}
