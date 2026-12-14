import { Agent, type frames, type Party, type Session, type SessionEnd, type ToolResult, type UserSaid } from '@sentdm/voice-agents';
import { type CallPort, Conversation, type Timers } from './conversation';
import { normalize } from './phone';
import type { Services } from './services';

/** The part of a Voice Agents session that this app uses. The SDK's Session satisfies it, and tests pass a fake. */
export interface SessionLike {
  readonly id: string;
  readonly callId: string;
  readonly from: Party;
  say(text: string, options?: { last?: boolean; interruptible?: boolean }): void;
  transfer(to: string): Promise<{ ok: boolean }>;
  hangup(): Promise<unknown>;
}

export interface AgentOptions {
  /** Overrides the Sent voice address. The mock Sent in `scripts/mock-sent.ts` uses it. */
  url?: string;
  timers?: Timers;
  fillerMs?: number;
}
/** The caller ID as E.164, or null when the call has none. It is logged and keys the lookup limits. It identifies nobody. */
export function callerNumber(from: Party, defaultCountry: string): string | null {
  return from.kind === 'number' && from.value ? normalize(from.value, defaultCountry) : null;
}

class SessionPort implements CallPort {
  constructor(private readonly session: SessionLike) {}

  say(text: string, options?: { interruptible?: boolean }): void {
    this.session.say(text, options);
  }

  async transfer(number: string): Promise<boolean> {
    try {
      return (await this.session.transfer(number)).ok;
    } catch {
      return false;
    }
  }

  async hangup(): Promise<void> {
    await this.session.hangup();
  }
}

/** Serves calls on the Sent Voice Agents protocol. One Conversation runs per session. */
export class MidCallAgent extends Agent {
  private readonly conversations = new Map<string, Conversation>();

  constructor(
    private readonly deps: Services,
    private readonly options: AgentOptions = {},
  ) {
    super({
      apiKey: deps.config.sentApiKey,
      agentId: deps.config.voiceAgentId,
      ...(options.url && { url: options.url }),
      logger: {
        info: (message) => deps.log.info(message),
        warn: (message) => deps.log.warn(message),
        error: (message) => deps.log.warn(message),
      },
    });
  }

  /** The number of calls this agent is on now. */
  get activeCalls(): number {
    return this.conversations.size;
  }

  conversationFor(sessionId: string): Conversation | undefined {
    return this.conversations.get(sessionId);
  }

  async startSession(session: SessionLike): Promise<void> {
    const conversation = new Conversation(this.deps, {
      callId: session.callId,
      sessionId: session.id,
      callerPhone: callerNumber(session.from, this.deps.config.defaultCountryCode),
      port: new SessionPort(session),
      ...(this.options.timers && { timers: this.options.timers }),
      ...(this.options.fillerMs !== undefined && { fillerMs: this.options.fillerMs }),
    });
    this.conversations.set(session.id, conversation);
    await conversation.start();
  }

  /** A text session turn. A correction replaces the caller's previous words. */
  hear(session: SessionLike, said: { text: string; correction?: boolean }): void {
    this.conversations.get(session.id)?.hear(said.text, said.correction === true);
  }

  async finishSession(session: SessionLike, reason: string): Promise<void> {
    const conversation = this.conversations.get(session.id);
    this.conversations.delete(session.id);
    await conversation?.end(reason.slice(0, 80));
  }

  /** The SDK closes a connection that is silent for three heartbeat intervals, and has no option to change that. The log line shows the interval Sent chose. */
  override async onConnected(ready: frames.ConnectionReady): Promise<void> {
    this.deps.log.info(`Connected to Sent. Heartbeat every ${ready.heartbeat_interval_ms} ms, so a silent connection is closed after ${3 * ready.heartbeat_interval_ms} ms.`);
  }

  override async onSessionStart(session: Session): Promise<void> {
    await this.startSession(session);
  }

  override async onUserSaid(session: Session, said: UserSaid): Promise<void> {
    this.hear(session, said);
  }

  override async onSessionEnd(session: Session, end: SessionEnd): Promise<void> {
    await this.finishSession(session, end.reason);
  }

  override async onSessionLost(session: Session): Promise<void> {
    await this.finishSession(session, 'agent_unreachable');
  }

  override async onToolResult(_session: Session, result: ToolResult): Promise<void> {
    if (!result.ok) this.deps.log.warn(`A call tool failed on Sent (${result.error?.code ?? 'no code'}).`);
  }
}

export function createAgent(services: Services, options: AgentOptions = {}): MidCallAgent {
  return new MidCallAgent(services, options);
}
