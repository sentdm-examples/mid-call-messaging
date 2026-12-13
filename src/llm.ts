/** The language model seam: messages in, assistant text and tool calls out, over plain fetch. */

export interface ToolSpec {
  name: string;
  description: string;
  /** A JSON schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Set when the model sent arguments that are not a JSON object. */
  error: string | null;
}

export interface ToolResultItem {
  callId: string;
  content: string;
  isError: boolean;
}

export interface Message {
  role: 'user' | 'assistant';
  text: string;
  toolCalls: ToolCall[];
  toolResults: ToolResultItem[];
}

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
}

export type LLMErrorKind = 'timeout' | 'connection' | 'server' | 'rate_limit' | 'auth' | 'bad_request' | 'invalid_response';

/** The model could not answer. The message names the kind and never carries the API key or the request. */
export class LLMError extends Error {
  readonly kind: LLMErrorKind;

  constructor(kind: LLMErrorKind, message: string) {
    super(message);
    this.name = 'LLMError';
    this.kind = kind;
  }
}

export interface LLM {
  complete(system: string, messages: readonly Message[], tools: readonly ToolSpec[], signal?: AbortSignal): Promise<Completion>;
}

export interface LlmOptions {
  provider: 'anthropic' | 'openai';
  apiKey: string;
  model: string;
  baseUrl: string | null;
  /** One budget for the whole request, including retries. */
  timeoutMs: number;
  maxRetries?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Returns a number in [0, 1) for the retry jitter. */
  random?: () => number;
}

const ANTHROPIC_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const OPENAI_URL = 'https://api.openai.com/v1';
const MAX_OUTPUT_TOKENS = 400;
const MAX_RESPONSE_BYTES = 262_144;
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const MAX_RETRY_AFTER_MS = 2000;

const missingResult = (callId: string): ToolResultItem => ({ callId, content: 'No result was recorded for this tool call.', isError: true });

/**
 * Both providers refuse a history in which a tool call has no result, or a result has no call before it. This gives
 * every call exactly one result in the user message right after it: a missing one is filled in as an error, and a
 * stray one is dropped. The messages must already alternate.
 */
function pairToolResults(messages: Message[]): Message[] {
  const paired: Message[] = [];
  let open: ToolCall[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const given = new Map(message.toolResults.map((item) => [item.callId, item]));
      paired.push({ ...message, toolResults: open.map((call) => given.get(call.id) ?? missingResult(call.id)) });
      open = [];
    } else {
      paired.push(message);
      open = message.toolCalls;
    }
  }
  if (open.length > 0) paired.push({ role: 'user', text: '', toolCalls: [], toolResults: open.map((call) => missingResult(call.id)) });
  return paired;
}

/** Joins neighbours with the same role, because both providers want roles to alternate. Every tool call gets its result. */
export function mergeMessages(messages: readonly Message[]): Message[] {
  const merged: Message[] = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (previous && previous.role === message.role) {
      const joiner = message.role === 'user' ? '\n' : ' ';
      merged[merged.length - 1] = {
        role: previous.role,
        text: [previous.text, message.text].filter(Boolean).join(joiner),
        toolCalls: [...previous.toolCalls, ...message.toolCalls],
        toolResults: [...previous.toolResults, ...message.toolResults],
      };
    } else {
      merged.push({ ...message });
    }
  }
  return pairToolResults(merged);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function statusError(status: number, body: unknown): LLMError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const type = error && typeof error.type === 'string' ? ` (${error.type.slice(0, 60)})` : '';
  if (status === 401 || status === 403) return new LLMError('auth', `The language model refused the API key (${status}).`);
  if (status === 429) return new LLMError('rate_limit', 'The language model is rate limiting requests (429).');
  if (status >= 500 || status === 408 || status === 409) return new LLMError('server', `The language model had a server error (${status}).`);
  return new LLMError('bad_request', `The language model rejected the request (${status})${type}.`);
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new LLMError('invalid_response', 'The language model answer is larger than the allowed size.');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new LLMError('invalid_response', 'The language model answer is larger than the allowed size.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class HttpChat {
  protected readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxRetries: number;
  private readonly maxBytes: number;

  constructor(
    protected readonly options: LlmOptions,
    defaultUrl: string,
  ) {
    this.baseUrl = (options.baseUrl ?? defaultUrl).replace(/\/+$/, '');
    this.fetcher = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.maxRetries = options.maxRetries ?? 2;
    this.maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  /** Posts JSON under one time budget. Transient failures retry with jitter until the budget or the retries run out. */
  protected async post(url: string, headers: Record<string, string>, body: unknown, outer?: AbortSignal): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.timeoutMs);
    const cancel = () => controller.abort();
    outer?.addEventListener('abort', cancel, { once: true });
    const started = Date.now();
    const payload = JSON.stringify(body);
    try {
      for (let attempt = 0; ; attempt++) {
        let error: LLMError;
        let retryAfterMs = 0;
        try {
          const response = await this.fetcher(url, { method: 'POST', headers, body: payload, signal: controller.signal });
          if (response.status === 200) return this.parse(await readCapped(response, this.maxBytes));
          const retryAfter = Number(response.headers.get('retry-after'));
          if (Number.isFinite(retryAfter) && retryAfter > 0) retryAfterMs = Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(await readCapped(response, this.maxBytes));
          } catch {
            parsed = null;
          }
          error = statusError(response.status, parsed);
          if (!RETRYABLE.has(response.status)) throw error;
        } catch (caught) {
          if (caught instanceof LLMError && !(caught.kind === 'server' || caught.kind === 'rate_limit' || caught.kind === 'connection')) throw caught;
          if (caught instanceof LLMError) error = caught;
          else if (controller.signal.aborted) {
            if (timedOut) throw new LLMError('timeout', `The language model did not answer within ${this.options.timeoutMs / 1000} seconds.`);
            throw new LLMError('connection', 'The request to the language model was cancelled.');
          } else error = new LLMError('connection', 'Could not reach the language model.');
        }
        if (attempt >= this.maxRetries) throw error;
        const delay = Math.max(retryAfterMs, Math.min(2000, 250 * 2 ** attempt) * (0.5 + this.random()));
        if (started + this.options.timeoutMs - Date.now() <= delay) throw error;
        await this.sleep(delay);
      }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', cancel);
    }
  }

  private parse(text: string): Record<string, unknown> {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      throw new LLMError('invalid_response', 'The language model answered with something that is not JSON.');
    }
    if (!isRecord(document)) throw new LLMError('invalid_response', 'The language model answer was not a JSON object.');
    return document;
  }
}

function toolCall(id: unknown, name: unknown, input: unknown): ToolCall | null {
  if (typeof id !== 'string' || id === '') return null;
  const callName = typeof name === 'string' ? name : '';
  if (isRecord(input)) return { id, name: callName, arguments: input, error: null };
  return { id, name: callName, arguments: {}, error: 'The tool arguments were not an object.' };
}

export class AnthropicChat extends HttpChat implements LLM {
  constructor(options: LlmOptions) {
    super(options, ANTHROPIC_URL);
  }

  buildBody(system: string, messages: readonly Message[], tools: readonly ToolSpec[]): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system,
      messages: mergeMessages(messages).map((message) => this.message(message)),
    };
    if (tools.length > 0) body.tools = tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
    return body;
  }

  private message(message: Message): Record<string, unknown> {
    if (message.toolCalls.length === 0 && message.toolResults.length === 0) return { role: message.role, content: message.text };
    const blocks: Record<string, unknown>[] = message.toolResults.map((item) => ({ type: 'tool_result', tool_use_id: item.callId, content: item.content, is_error: item.isError }));
    if (message.text) blocks.push({ type: 'text', text: message.text });
    for (const call of message.toolCalls) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
    return { role: message.role, content: blocks };
  }

  async complete(system: string, messages: readonly Message[], tools: readonly ToolSpec[], signal?: AbortSignal): Promise<Completion> {
    const document = await this.post(
      `${this.baseUrl}/v1/messages`,
      { 'x-api-key': this.options.apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' },
      this.buildBody(system, messages, tools),
      signal,
    );
    const content = document.content;
    if (!Array.isArray(content)) throw new LLMError('invalid_response', 'The language model answer has no content.');
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text.trim());
      else if (block.type === 'tool_use') {
        const call = toolCall(block.id, block.name, block.input);
        if (call) toolCalls.push(call);
      }
    }
    return { text: texts.join(' '), toolCalls };
  }
}

export class OpenAIChat extends HttpChat implements LLM {
  constructor(options: LlmOptions) {
    super(options, OPENAI_URL);
  }

  buildBody(system: string, messages: readonly Message[], tools: readonly ToolSpec[]): Record<string, unknown> {
    const wire: Record<string, unknown>[] = [{ role: 'system', content: system }];
    for (const message of mergeMessages(messages)) wire.push(...this.messages(message));
    const body: Record<string, unknown> = { model: this.options.model, max_tokens: MAX_OUTPUT_TOKENS, messages: wire };
    if (tools.length > 0) body.tools = tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
    return body;
  }

  private messages(message: Message): Record<string, unknown>[] {
    if (message.role === 'assistant') {
      const entry: Record<string, unknown> = { role: 'assistant', content: message.text || null };
      if (message.toolCalls.length > 0) {
        entry.tool_calls = message.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
      }
      return [entry];
    }
    const wire: Record<string, unknown>[] = message.toolResults.map((item) => ({ role: 'tool', tool_call_id: item.callId, content: item.content }));
    if (message.text) wire.push({ role: 'user', content: message.text });
    return wire;
  }

  async complete(system: string, messages: readonly Message[], tools: readonly ToolSpec[], signal?: AbortSignal): Promise<Completion> {
    const document = await this.post(
      `${this.baseUrl}/chat/completions`,
      { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
      this.buildBody(system, messages, tools),
      signal,
    );
    const first = Array.isArray(document.choices) ? document.choices[0] : undefined;
    const message = isRecord(first) ? first.message : undefined;
    if (!isRecord(message)) throw new LLMError('invalid_response', 'The language model answer has no message.');
    const toolCalls: ToolCall[] = [];
    if (Array.isArray(message.tool_calls)) {
      for (const raw of message.tool_calls) {
        if (!isRecord(raw) || !isRecord(raw.function)) continue;
        const call = this.parseCall(raw.id, raw.function.name, raw.function.arguments);
        if (call) toolCalls.push(call);
      }
    }
    return { text: typeof message.content === 'string' ? message.content.trim() : '', toolCalls };
  }

  private parseCall(id: unknown, name: unknown, raw: unknown): ToolCall | null {
    if (raw === undefined || raw === null || raw === '') return toolCall(id, name, {});
    if (typeof raw !== 'string') return toolCall(id, name, raw);
    try {
      return toolCall(id, name, JSON.parse(raw));
    } catch {
      const call = toolCall(id, name, {});
      return call ? { ...call, error: 'The tool arguments were not valid JSON.' } : null;
    }
  }
}

export function createLlm(options: LlmOptions): LLM {
  return options.provider === 'anthropic' ? new AnthropicChat(options) : new OpenAIChat(options);
}
