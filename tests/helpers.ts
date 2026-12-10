import { type Config, loadConfig } from '../src/config';
import { DEMO_CUSTOMERS } from '../src/customers';
import { type CallPort, Conversation, type Timers } from '../src/conversation';
import type { Completion, LLM, Message, ToolCall, ToolSpec } from '../src/llm';
import type { Messenger, TextAccepted, TextRequest, TextStatus } from '../src/messenger-types';
import { createServices, type Services } from '../src/services';
import type { Clock, Store } from '../src/store';
import { openTestStore } from './store-open';
import type { CustomerRecord } from '../src/store';

export const ELENA = DEMO_CUSTOMERS[0] as CustomerRecord;
export const TOM = DEMO_CUSTOMERS[1] as CustomerRecord;
export const SUPPORT = '+14155550100';

export function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    SENT_DM_API_KEY: 'sk_test_fake_key',
    SENT_VOICE_AGENT_ID: 'agent_fake',
    SUPPORT_LINE_NUMBER: SUPPORT,
    LLM_API_KEY: 'llm_fake_key',
    SESSION_SECRET: 'unit-test-session-secret-0123456789',
    HTTP_HOST: '127.0.0.1',
    ...extra,
  };
}

export const testConfig = (extra: Record<string, string> = {}): Config => loadConfig(testEnv(extra));

export class TestClock {
  time = Date.UTC(2026, 11, 10, 12, 0, 0);
  readonly now: Clock = () => this.time;

  advance(ms: number): void {
    this.time += ms;
  }
}

/** A Sent stand in: records every request and fails on demand. */
export class FakeMessenger implements Messenger {
  readonly sent: TextRequest[] = [];
  /** Consumed in order, one per send. Empty means the send works. */
  outcomes: (Error | 'ok')[] = [];
  /** When set, a send waits for it. A test uses it to hold a send open. */
  gate: Promise<void> | null = null;
  /** Runs on every send, before the outcome. A test uses it to move the clock while a send is slow. */
  onSend: (() => void) | null = null;
  private readonly ids = new Map<string, string>();

  async sendText(request: TextRequest): Promise<TextAccepted> {
    this.sent.push({ ...request, parameters: { ...request.parameters } });
    this.onSend?.();
    if (this.gate) await this.gate;
    const next = this.outcomes.shift();
    if (next instanceof Error) throw next;
    let id = this.ids.get(request.idempotencyKey);
    if (!id) {
      id = `msg_${this.ids.size + 1}`;
      this.ids.set(request.idempotencyKey, id);
    }
    return { messageId: id };
  }

  async textStatus(_messageId: string): Promise<TextStatus> {
    return { status: 'delivered', price: 0.01, reason: null };
  }

  /** The code of the latest code text, or null. */
  lastCode(param = 'code'): string | null {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const value = this.sent[i]?.parameters[param];
      if (value) return value;
    }
    return null;
  }

  get uniqueKeys(): string[] {
    return [...new Set(this.sent.map((request) => request.idempotencyKey))];
  }
}

export type ScriptItem = Completion | Error | ((request: { messages: Message[]; signal?: AbortSignal }) => Completion | Promise<Completion>);

export interface LlmCall {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
}

/** A model that plays a script. Every request is kept so a test can read what the model was shown. */
export class ScriptedLlm implements LLM {
  readonly calls: LlmCall[] = [];

  constructor(public script: ScriptItem[] = []) {}

  async complete(system: string, messages: readonly Message[], tools: readonly ToolSpec[], signal?: AbortSignal): Promise<Completion> {
    const snapshot = structuredClone([...messages]);
    this.calls.push({ system, messages: snapshot, tools: [...tools] });
    const next = this.script.shift();
    if (next === undefined) throw new Error('The scripted model has no more answers.');
    if (next instanceof Error) throw next;
    const work = typeof next === 'function' ? Promise.resolve(next({ messages: snapshot, ...(signal && { signal }) })) : Promise.resolve(next);
    if (!signal) return work;
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(new Error('aborted'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    return Promise.race([work, aborted]);
  }

  /** Everything the model was shown, as one string, for "never saw this" checks. */
  get seen(): string {
    return JSON.stringify(this.calls.map((call) => [call.system, call.messages]));
  }
}

export const say = (text: string): Completion => ({ text, toolCalls: [] });
export const useTools = (text: string, ...calls: [name: string, args?: Record<string, unknown>][]): Completion => ({
  text,
  toolCalls: calls.map(([name, args], index): ToolCall => ({ id: `tool_${name}_${index}`, name, arguments: args ?? {}, error: null })),
});

export class FakePort implements CallPort {
  readonly said: string[] = [];
  /** The options of each say, in step with `said`. */
  readonly sayOptions: ({ interruptible?: boolean } | undefined)[] = [];
  readonly transfers: string[] = [];
  hungUp = false;
  transferResult = true;
  sayFails = false;

  say(text: string, options?: { interruptible?: boolean }): void {
    if (this.sayFails) throw new Error('the call ended');
    this.said.push(text);
    this.sayOptions.push(options);
  }

  async transfer(number: string): Promise<boolean> {
    this.transfers.push(number);
    return this.transferResult;
  }

  async hangup(): Promise<void> {
    this.hungUp = true;
  }

  get spoken(): string {
    return this.said.join(' | ');
  }
}

/** Timers that run nothing until a test fires them. */
export class FakeTimers implements Timers {
  private next = 1;
  readonly pending = new Map<number, () => void>();
  private readonly delays = new Map<number, number>();
  cleared = 0;

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, callback);
    this.delays.set(id, ms);
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number' && this.pending.delete(handle)) this.cleared++;
  }

  /** How many timers of this delay are waiting. */
  count(ms: number): number {
    return [...this.pending.keys()].filter((id) => this.delays.get(id) === ms).length;
  }

  /** Runs the waiting timers of this delay. */
  fire(ms: number): void {
    for (const [id, callback] of [...this.pending]) {
      if (this.delays.get(id) !== ms) continue;
      this.pending.delete(id);
      callback();
    }
  }

  fireAll(): void {
    for (const [id, callback] of [...this.pending]) {
      this.pending.delete(id);
      callback();
    }
  }
}

export interface Harness {
  config: Config;
  services: Services;
  store: Store;
  clock: TestClock;
  messenger: FakeMessenger;
  llm: ScriptedLlm;
  logs: string[];
  sleeps: number[];
}

export async function createHarness(options: { env?: Record<string, string>; script?: ScriptItem[]; randomInt?: (min: number, max: number) => number; store?: Store } = {}): Promise<Harness> {
  const config = testConfig(options.env);
  const clock = new TestClock();
  const messenger = new FakeMessenger();
  const llm = new ScriptedLlm(options.script ?? []);
  const logs: string[] = [];
  const sleeps: number[] = [];
  const store = options.store ?? (await openTestStore());
  const services = await createServices(config, {
    messenger,
    llm,
    clock: clock.now,
    store,
    log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.randomInt && { randomInt: options.randomInt }),
  });
  return { config, services, store, clock, messenger, llm, logs, sleeps };
}

let callCounter = 0;

/** Starts a call row, as a conversation would, so texts and codes have a call to belong to. */
export async function startCall(harness: Harness, callerPhone: string | null = ELENA.phone): Promise<string> {
  const id = `call_test_${++callCounter}`;
  await harness.store.startCall({ id, sessionId: `sess_${callCounter}`, callerMasked: callerPhone ? '+1415***0111' : null }, harness.clock.now());
  return id;
}

export interface Live {
  harness: Harness;
  conversation: Conversation;
  port: FakePort;
  timers: FakeTimers;
  callId: string;
}

export async function startConversation(
  harness: Harness,
  options: { callerPhone?: string | null; timers?: FakeTimers; port?: FakePort } = {},
): Promise<Live> {
  const port = options.port ?? new FakePort();
  const timers = options.timers ?? new FakeTimers();
  const callId = `call_conv_${++callCounter}`;
  const conversation = new Conversation(harness.services, {
    callId,
    sessionId: `sess_${callCounter}`,
    callerPhone: options.callerPhone === undefined ? ELENA.phone : options.callerPhone,
    port,
    timers,
  });
  await conversation.start();
  return { harness, conversation, port, timers, callId };
}

/** Takes a call past the identity steps, as if the caller had said the account number and the mobile number. */
export function identified(live: Live, customer: CustomerRecord = ELENA): void {
  live.conversation.ctx.identify(customer);
}

/** A phone number as a caller says it, digit by digit. */
export const spellNumber = spell;

/** Says something as the caller and waits until the answer is done. */
export async function hear(live: Live, text: string, correction = false): Promise<void> {
  live.conversation.hear(text, correction);
  await live.conversation.idle();
}

/** Spells a code as words, the way a caller reads it aloud. */
export function spell(code: string): string {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  return [...code].map((digit) => words[Number(digit)]).join(' ');
}
