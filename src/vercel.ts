/**
 * The entry of the app as a Vercel Function. `npm run build:vercel` bundles this file into `api/server.js`.
 *
 * Vercel loads the module and uses its default export, an `http.Server` that it does not ask to listen. The server is
 * built when the module loads. The services, the database and the voice server are made on the first request, once per
 * instance, and every later request reuses them. A function has no persistent disk and no signal that tells it to stop, so
 * this entry needs Postgres, takes Sent's connection in (`VOICE_MODE=serve`), runs no timer, and reads delivery statuses
 * when the dashboard asks and after each call.
 */
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { waitUntil } from '@vercel/functions';
import type { Api } from './api';
import { type AppParts, type BuildOptions, buildApp } from './app';
import { proxyHops, type TrustProxy } from './auth';
import { type Config, ConfigError, loadConfig } from './config';
import { createHttpServer } from './server';
import { consoleLogger, type Logger, redactDigits } from './store';
import type { VoiceServer } from './voice-server';

/** A function that ends a call is cut at its longest run time, so a call must end before that. The longest plan is 800 seconds and the shortest is 300. */
const DEFAULT_MAX_CALL_SECONDS = '270';
/** How long a failed start is remembered before the next request tries again. */
const RETRY_AFTER_MS = 5_000;

/** A start that failed for a reason the operator can fix, with words that are safe to show to anyone who asks. */
export class NotReady extends Error {
  constructor(
    readonly publicMessage: string,
    readonly code: string,
  ) {
    super(publicMessage);
    this.name = 'NotReady';
  }
}

/**
 * The environment of the function with the defaults of Vercel filled in, and nothing that the operator set replaced. The
 * function sits behind one proxy of Vercel, listens on every address, takes Sent's connection in, and names itself by the
 * production address of the project.
 */
export function prepareVercelEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const prepared: NodeJS.ProcessEnv = { ...env };
  const fill = (name: string, value: string | undefined) => {
    if (!prepared[name]?.trim() && value) prepared[name] = value;
  };
  fill('VOICE_MODE', 'serve');
  fill('TRUST_PROXY', '1');
  fill('HTTP_HOST', '0.0.0.0');
  fill('MAX_CALL_SECONDS', DEFAULT_MAX_CALL_SECONDS);
  const production = env.VERCEL_PROJECT_PRODUCTION_URL?.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  fill('PUBLIC_BASE_URL', production ? `https://${production}` : undefined);
  return prepared;
}

/** The words of a failed start that anyone may read: the names of the settings to fix, and never a value. */
function publicWords(error: unknown): { message: string; code: string } {
  if (error instanceof NotReady) return { message: error.publicMessage, code: error.code };
  if (error instanceof Error && /^(Could not open the database named by DATABASE_URL|TRUST_PROXY must be)/.test(error.message)) return { message: error.message, code: 'start_failed' };
  return { message: 'The app could not start. Read the log of the function for the reason.', code: 'start_failed' };
}

/** Hides the web and database addresses in a message, because an address can hold a password. */
function redactAddresses(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]');
}

function parseTrustProxy(value: string | undefined): TrustProxy {
  const raw = (value ?? '').trim();
  if (raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

/** Everything that a request needs once the function has started. */
export interface Runtime extends AppParts {
  config: Config;
  /** A server that never listens. It only carries the `upgrade` handler of the voice server. */
  voiceHost: Server;
  voice: VoiceServer;
}

export interface VercelEntryOptions {
  env?: NodeJS.ProcessEnv;
  /** Replaces parts of the app, for tests. */
  build?: BuildOptions;
  log?: Logger;
  clock?: () => number;
  /** How long a failed start is remembered. */
  retryAfterMs?: number;
}

export interface VercelEntry {
  /** The server to export. It does not listen. */
  server: Server;
  /** Starts the app on the first call, and returns the same one afterwards. Rejects while the start is failing. */
  ready(): Promise<Runtime>;
  /** Stops what was started. A function is not told to stop, so only tests use it. */
  close(): Promise<void>;
}

const unavailable = (error: unknown): Response => {
  const { message, code } = publicWords(error);
  return new Response(JSON.stringify({ error: message, code }), {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' },
  });
};

function refuse(socket: Duplex, error: unknown): void {
  const { message, code } = publicWords(error);
  const body = JSON.stringify({ error: message, code });
  socket.end(`HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

export function createVercelEntry(options: VercelEntryOptions = {}): VercelEntry {
  const log = options.log ?? consoleLogger;
  const clock = options.clock ?? Date.now;
  const retryAfterMs = options.retryAfterMs ?? RETRY_AFTER_MS;
  // The environment is read when the function starts, so a start that failed on a setting can succeed once it is set.
  const currentEnv = () => prepareVercelEnv(options.env ?? process.env);

  async function start(): Promise<Runtime> {
    const env = currentEnv();
    if (!env.DATABASE_URL?.trim()) {
      throw new NotReady('DATABASE_URL is not set. A Vercel function has no persistent disk, so SQLite cannot be used. Add a Postgres database to the project and set DATABASE_URL.', 'database_required');
    }
    let config: Config;
    try {
      config = loadConfig(env);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      // The full problems go to the log of the function. The answer names only the settings, because a problem can quote a value.
      for (const problem of error.problems) log.warn(redactDigits(`Setting problem: ${problem}`));
      const names = [...new Set(error.problems.map((problem) => /^[A-Z][A-Z0-9_]+/.exec(problem)?.[0]).filter((name): name is string => Boolean(name)))];
      throw new NotReady(`The app is not configured. Check these settings of the project: ${names.join(', ') || 'see the log of the function'}.`, 'not_configured');
    }
    const parts = await buildApp(config, { waitUntil, ...options.build });
    const voiceHost = createServer();
    const voice = parts.attachVoice(voiceHost);
    if (!voice) throw new NotReady('VOICE_MODE is connect, and a function cannot hold a connection out to Sent. Remove VOICE_MODE or set it to serve.', 'voice_mode');
    log.info('The app started. Sent connects in at /voice/ws.');
    return { ...parts, config, voiceHost, voice };
  }

  let current: Promise<Runtime> | null = null;
  let failedAt: number | null = null;
  const ready = (): Promise<Runtime> => {
    if (current && (failedAt === null || clock() - failedAt < retryAfterMs)) return current;
    failedAt = null;
    const attempt: Promise<Runtime> = start().catch((error: unknown) => {
      if (current === attempt) failedAt = clock();
      log.warn(redactDigits(redactAddresses(`The app could not start: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`)).slice(0, 300));
      throw error;
    });
    current = attempt;
    return attempt;
  };

  // The API of the server is the one of the runtime, found when a request arrives.
  const api: Api = {
    async handle(request, info) {
      try {
        return await (await ready()).api.handle(request, info);
      } catch (error) {
        return unavailable(error);
      }
    },
  };

  const first = currentEnv();
  let trustProxy: TrustProxy = parseTrustProxy(first.TRUST_PROXY);
  try {
    proxyHops(trustProxy);
  } catch {
    // The start reports it. The server still has to exist, so it takes the default meanwhile.
    trustProxy = 1;
  }
  const server = createHttpServer({ api, host: first.HTTP_HOST ?? '0.0.0.0', trustProxy });

  // An upgrade waits for the start, then goes to the voice server as if it had arrived there.
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    ready().then(
      (runtime) => {
        runtime.voiceHost.emit('upgrade', request, socket, head);
      },
      (error: unknown) => refuse(socket, error),
    );
  });

  return {
    server,
    ready,
    async close() {
      if (!current) return;
      const runtime = await current.catch(() => null);
      if (!runtime) return;
      runtime.poller.stop();
      await runtime.voice.close();
      await runtime.services.close();
    },
  };
}

const entry = createVercelEntry();
export default entry.server;
