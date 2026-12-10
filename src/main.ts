import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Refused } from '@sentdm/voice-agents';
import { type BuildOptions, buildApp } from './app';
import type { MidCallAgent } from './agent';
import { type Config, ConfigError, loadConfig, startupWarnings } from './config';
import type { Services } from './services';
import { type Logger, redactDigits } from './store';
import { type RunningServer, startServer } from './server';
import type { StatusPoller } from './status-poller';
import type { VoiceServer } from './voice-server';

export interface StartOptions extends BuildOptions {
  /** Replaces PORT. 0 picks a free port. */
  port?: number;
  /** How long a stop waits for live calls to end after the agent stops. */
  drainMs?: number;
  /** Receives the address lines. They hold a port, which the log would redact as a digit run. The default is the console. */
  print?: (line: string) => void;
}

export interface App {
  services: Services;
  http: RunningServer;
  agent: MidCallAgent;
  /** Reads the delivery status of recent texts from Sent. In connect mode it runs on a timer, whether or not a webhook is set up. */
  poller: StatusPoller;
  /** In serve mode, the connections that Sent opened to this app. Null in connect mode. */
  voice: VoiceServer | null;
  /** Settles when the agent stops. It rejects when Sent refuses the connection. In serve mode it is already settled. */
  agentRun: Promise<void>;
  stop(): Promise<void>;
}

/** Starts the dashboard server and the voice agent on one set of services. */
export async function startApp(config: Config, options: StartOptions = {}): Promise<App> {
  const { services, poller, api, agent, attachVoice } = await buildApp(config, options);
  const http = await startServer({ api, host: config.host, port: options.port ?? config.port, trustProxy: config.trustProxy });
  const print = options.print ?? ((line: string) => console.log(line));
  print(`Dashboard at http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${http.port}`);

  // Sent connects in to this server, or this app connects out to Sent.
  const voice = attachVoice(http.server);
  let agentRun: Promise<void>;
  if (voice) {
    print('Voice calls: Sent connects in to /voice/ws on this server');
    agentRun = Promise.resolve();
  } else {
    print(`Voice agent connecting to ${new URL(agent.url).host}`);
    agentRun = agent.run();
    // A refusal is reported by the caller of startApp through agentRun. This keeps an unobserved one from crashing the process.
    agentRun.catch(() => undefined);
  }

  let stopping: Promise<void> | null = null;
  const stop = () => {
    stopping ??= (async () => {
      poller.stop();
      if (voice) await voice.close();
      else agent.stop();
      const deadline = Date.now() + (options.drainMs ?? 5_000);
      while (agent.activeCalls > 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
      await agentRun.catch(() => undefined);
      await http.close();
      await services.close();
    })();
    return stopping;
  };

  return { services, http, agent, poller, voice, agentRun, stop };
}

/** A short, redacted description of something that was thrown. It never includes a stack. */
function describeThrown(thrown: unknown): string {
  const text = thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : typeof thrown === 'string' ? thrown : typeof thrown;
  return redactDigits(text).replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Logs what would otherwise end the process without a word. A rejection that nobody handled is logged and the app
 * keeps running, so live calls are not dropped for one failed task. An uncaught exception leaves the app in an unknown
 * state, so it is logged and the process exits with code 1.
 */
export function installProcessHandlers(log: Logger, target: NodeJS.EventEmitter = process, exit: (code: number) => void = (code) => process.exit(code)): void {
  target.on('unhandledRejection', (reason: unknown) => {
    log.warn(`An unhandled promise rejection was caught (${describeThrown(reason)}). Live calls continue.`);
  });
  target.on('uncaughtException', (error: unknown) => {
    log.warn(`An uncaught exception stopped the app (${describeThrown(error)}).`);
    exit(1);
  });
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error('The settings are not complete:');
    for (const problem of error.problems) console.error(`  ${problem}`);
    console.error('Copy .env.example to .env and fill in the values, then start again.');
    process.exit(1);
  }

  for (const warning of startupWarnings(config)) console.warn(`Warning: ${warning}`);
  const app = await startApp(config);
  const log = app.services.log;
  installProcessHandlers(log);

  app.agentRun.catch((error: unknown) => {
    if (error instanceof Refused) log.warn(`Sent refused the voice agent connection (${error.status}): ${error.reason}. The dashboard stays up. Open the Readiness tab for what to fix.`);
    else log.warn(`The voice agent stopped: ${error instanceof Error ? error.name : 'unknown error'}.`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      log.warn('A second signal arrived. Exiting now.');
      process.exit(1);
    }
    shuttingDown = true;
    log.info(`${signal} received. Stopping the agent and waiting for live calls to end.`);
    app.stop().then(
      () => {
        log.info('Stopped.');
        process.exit(0);
      },
      () => process.exit(1),
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (import.meta.url === entry) {
  main().catch((error: unknown) => {
    console.error(`The app could not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
