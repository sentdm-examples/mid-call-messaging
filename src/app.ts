/**
 * Builds the parts of the app that do not depend on how it is hosted: the services, the router, the voice agent and the
 * delivery status poller. `src/main.ts` runs them on a server that listens on a port, and `src/vercel.ts` runs them in a
 * Vercel Function. The voice agent is reached in one of two ways, by `VOICE_MODE`: the app connects out to Sent, or Sent
 * connects in to `/voice/ws` on this app.
 */
import type { Server } from 'node:http';
import { type AgentOptions, MidCallAgent, type SessionLike } from './agent';
import { type Api, createApi } from './api';
import type { Config } from './config';
import { SentAdmin } from './messenger';
import { createServices, type Services, type ServicesDeps } from './services';
import { AFTER_CALL_DELAYS_MS, createStatusPoller, pollAfterCall, type StatusPoller, startStatusPoller } from './status-poller';
import { attachVoiceServer, type VoiceServer } from './voice-server';

export interface BuildOptions {
  /** Replaces parts of the services, for tests and the demo. */
  services?: ServicesDeps;
  /** Points the account client of the dashboard at another Sent address, such as the mock. */
  sentBaseUrl?: string;
  /** Points the voice agent at another connection address. */
  agentUrl?: string;
  agent?: Omit<AgentOptions, 'url'>;
  /** How often the status poller looks for texts whose delivery is not known. The default is 5 seconds. Connect mode only. */
  statusPollMs?: number;
  /**
   * Keeps the host alive until a piece of work is done, as `waitUntil` of `@vercel/functions` does. The default lets the
   * work run in the background, which is right for a host that stays up.
   */
  waitUntil?: (work: Promise<unknown>) => void;
  /** The waits of the reads that follow a call in serve mode. */
  afterCallDelaysMs?: readonly number[];
}

export interface AppParts {
  services: Services;
  sent: SentAdmin;
  /** In connect mode it reads on a timer. In serve mode it has no timer and reads when asked. */
  poller: StatusPoller;
  api: Api;
  agent: MidCallAgent;
  /** In serve mode, takes the connections that Sent opens to `/voice/ws` on the server. Null in connect mode. */
  attachVoice(server: Server): VoiceServer | null;
}

/** The agent with a log line when the connection to Sent is ready. */
class ServedAgent extends MidCallAgent {
  override async onConnected(ready: { max_sessions: number }): Promise<void> {
    this.log.info(`Connected to ${new URL(this.url).host}. Sent puts up to ${ready.max_sessions} calls on this connection.`);
  }
}

export async function buildApp(config: Config, options: BuildOptions = {}): Promise<AppParts> {
  const services = await createServices(config, options.services);
  const sent = new SentAdmin({ apiKey: config.sentApiKey, sandbox: config.sandbox, ...(options.sentBaseUrl && { baseURL: options.sentBaseUrl }) });
  const serving = config.voiceMode === 'serve';
  const pollerDeps = { store: services.store, messenger: services.messenger, clock: services.clock, log: services.log };
  // A host that serves connections in has no long running timer to count on, so it reads statuses when the dashboard asks and after each call.
  const poller = serving ? createStatusPoller(pollerDeps) : startStatusPoller({ ...pollerDeps, ...(options.statusPollMs && { intervalMs: options.statusPollMs }) });
  const api = createApi({ services, sent, ...(serving && { refreshStatuses: () => poller.tick() }) });
  const agent = new ServedAgent(services, { ...options.agent, ...(options.agentUrl && { url: options.agentUrl }) });
  const waitUntil = options.waitUntil ?? ((work: Promise<unknown>) => void work.catch(() => undefined));

  const attachVoice = (server: Server): VoiceServer | null => {
    if (!serving) return null;
    // The calls are the same as in connect mode. After one ends, the texts of the call are read a few times.
    const voiceAgent = {
      startSession: (session: SessionLike) => agent.startSession(session),
      hear: (session: SessionLike, said: { text: string; correction?: boolean }) => agent.hear(session, said),
      finishSession: async (session: SessionLike, reason: string) => {
        await agent.finishSession(session, reason);
        waitUntil(pollAfterCall(poller, { delaysMs: options.afterCallDelaysMs ?? AFTER_CALL_DELAYS_MS }).catch(() => undefined));
      },
    };
    return attachVoiceServer(server, { agent: voiceAgent, config, store: services.store, log: services.log });
  };

  return { services, sent, poller, api, agent, attachVoice };
}
