/**
 * `npm run demo`: runs the whole app offline. A mock Sent, a scripted model and the real app run on this machine,
 * and three finished calls are played through the real agent, so the dashboard has data. Nothing leaves localhost.
 */
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { loadConfig } from '../src/config';
import { DEMO_CUSTOMERS } from '../src/customers';
import { buildLink } from '../src/links';
import { type App, startApp } from '../src/main';
import { SentMessenger } from '../src/messenger';
import { redactDigits } from '../src/store';
import { DemoLlm } from './demo-llm';
import { type MockSent, startMockSent } from './mock-sent';
import { DEMO_SUPPORT_NUMBER, prepareMockAccount, seedDemoCalls } from './seed-demo';

export const DEMO_PASSWORD = 'demo-passphrase-2026';
/** A signing secret for the demo only. It is the base64 of a plain sentence and protects nothing. */
export const DEMO_WEBHOOK_SECRET = 'whsec_ZGVtby13ZWJob29rLXNlY3JldC1mb3ItbG9jYWwtdXNlLW9ubHk=';

export interface Demo {
  url: string;
  /** The bill link of the first demo customer, good for one hour. It opens the sample bill page of this app. */
  billLink: string;
  password: string;
  /** The running app, for tests. */
  app: App;
  /** The mock Sent, for tests. */
  mock: MockSent;
  stop(): Promise<void>;
}

export interface DemoOptions {
  /** The port of the dashboard. 0 picks a free one. */
  port?: number;
  /** How often the app reads the delivery status of recent texts. The default is the app's own, 5 seconds. */
  statusPollMs?: number;
  /** Receives the progress lines. The default prints to the console. */
  log?: (line: string) => void;
}

/** A port that nothing listens on now. The demo needs it before the app starts, so that the links in the texts can name it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  const listening = Promise.withResolvers<void>();
  probe.once('error', listening.reject);
  probe.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = probe.address();
  const closed = Promise.withResolvers<void>();
  probe.close(() => closed.resolve());
  await closed.promise;
  if (address === null || typeof address === 'string') throw new Error('The demo could not find a free port.');
  return address.port;
}

export async function startDemo(options: DemoOptions = {}): Promise<Demo> {
  const log = options.log ?? ((line: string) => console.log(line));
  const mock = await startMockSent();
  try {
    const account = await prepareMockAccount(mock);
    const port = options.port || (await freePort());
    const config = loadConfig({
      SENT_DM_API_KEY: mock.apiKey,
      SENT_VOICE_AGENT_ID: account.agentId,
      SUPPORT_LINE_NUMBER: DEMO_SUPPORT_NUMBER,
      LLM_API_KEY: 'offline-demo-model',
      ADMIN_PASSWORD: DEMO_PASSWORD,
      SESSION_SECRET: 'demo-only-session-secret-0123456789',
      WEBHOOK_SECRET: DEMO_WEBHOOK_SECRET,
      HTTP_HOST: '127.0.0.1',
      // The links in the texts open the sample pages of this app.
      PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      DATABASE_PATH: ':memory:',
    });

    const app = await startApp(config, {
      port,
      ...(options.statusPollMs && { statusPollMs: options.statusPollMs }),
      services: {
        messenger: new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl }),
        llm: new DemoLlm(),
        log: { info: (line) => log(redactDigits(line)), warn: (line) => log(redactDigits(line)) },
      },
      sentBaseUrl: mock.restUrl,
      agentUrl: mock.wsUrl,
      drainMs: 500,
      print: log,
    });
    const url = `http://127.0.0.1:${app.http.port}`;

    let stopped: Promise<void> | null = null;
    const stop = () => {
      stopped ??= (async () => {
        await app.stop();
        await mock.close();
      })();
      return stopped;
    };

    try {
      await mock.waitForAgent(account.agentId);
      await seedDemoCalls({ mock, store: app.services.store, appUrl: url, webhookSecret: DEMO_WEBHOOK_SECRET, verificationParam: config.verificationParams[0] ?? 'code' });
    } catch (error) {
      await stop();
      throw error;
    }
    const first = DEMO_CUSTOMERS[0];
    if (!first) throw new Error('The demo has no customers.');
    const billLink = buildLink('bill', first, { linkBaseUrl: config.linkBaseUrl, linkSecret: config.linkSecret, linkTtlMs: 3_600_000 }, Date.now());
    return { url, billLink, password: DEMO_PASSWORD, app, mock, stop };
  } catch (error) {
    await mock.close();
    throw error;
  }
}

async function main(): Promise<void> {
  const demo = await startDemo({ ...(process.env.DEMO_PORT && { port: Number(process.env.DEMO_PORT) }) });
  console.log('');
  console.log('Brightline Fiber demo is running.');
  console.log(`  Dashboard  ${demo.url}`);
  // The password is a fixed, public value for this offline demo, so it is written out here and does not come from a variable.
  console.log('  Password   demo-passphrase-2026');
  // The link is a signed capability for the fictional data of the first demo customer. It works for one hour.
  console.log(`  Sample bill link  ${demo.billLink}`);
  console.log('');
  console.log('What is real: the app, the agent code, the database and the dashboard.');
  console.log('What is simulated: Sent (a mock on this machine), the language model (a scripted help desk) and the three calls.');
  console.log('A call from the browser page needs the real Sent service, so it is not available here.');
  console.log('Press Ctrl+C to stop.');

  let stopping = false;
  const shutdown = () => {
    if (stopping) process.exit(1);
    stopping = true;
    demo.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (import.meta.url === entry) {
  main().catch((error: unknown) => {
    console.error(`The demo could not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
