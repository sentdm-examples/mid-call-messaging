import type { Config } from './config';
import { loadCustomersFile, loadCustomersJson, seedDemoCustomers } from './customers';
import { Limits } from './limits';
import { createLlm, type LLM } from './llm';
import { openStore } from './open-store';
import { SentMessenger } from './messenger';
import type { Messenger } from './messenger-types';
import { buildGreeting, buildPrompt } from './prompt';
import { type Clock, consoleLogger, type Logger, type Store, systemClock } from './store';
import { TextService } from './texts';
import { ToolBox } from './tools';
import { Verification } from './verification';

export interface Services {
  config: Config;
  store: Store;
  clock: Clock;
  log: Logger;
  verification: Verification;
  limits: Limits;
  texts: TextService;
  tools: ToolBox;
  llm: LLM;
  messenger: Messenger;
  /** The system prompt for every call. */
  systemPrompt: string;
  /** What the caller hears first. */
  greeting: string;
  close(): Promise<void>;
}

/** Everything a test needs to replace. Without a messenger the Sent SDK is used, and without a store the one that DATABASE_URL or DATABASE_PATH names. */
export interface ServicesDeps {
  messenger?: Messenger;
  llm?: LLM;
  clock?: Clock;
  log?: Logger;
  store?: Store;
  /** Replaces the wait between tries of an unconfirmed send. */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces crypto.randomInt for the code. */
  randomInt?: (min: number, max: number) => number;
}

/** Wires the store, the rules and the clients into one object that a call uses. Seeds the demo customers, or loads CUSTOMERS_JSON or CUSTOMERS_FILE instead. */
export async function createServices(config: Config, deps: ServicesDeps = {}): Promise<Services> {
  const clock = deps.clock ?? systemClock;
  const log = deps.log ?? consoleLogger;
  const listed = config.customersJson ? loadCustomersJson(config.customersJson) : config.customersFile ? loadCustomersFile(config.customersFile) : null;
  const store = deps.store ?? (await openStore(config));
  if (listed) {
    await store.replaceCustomers(listed);
    log.info(`Loaded ${listed.length} customers from ${config.customersJson ? 'CUSTOMERS_JSON' : config.customersFile}.`);
  } else {
    await seedDemoCustomers(store);
  }
  await store.prune(clock());

  // Retries are ours, under one idempotency key, with a time budget. The SDK retrying inside each try would multiply the wait.
  const messenger = deps.messenger ?? new SentMessenger({ apiKey: config.sentApiKey, sandbox: config.sandbox, maxRetries: 0 });
  const llm =
    deps.llm ??
    createLlm({
      provider: config.llm.provider,
      apiKey: config.llm.apiKey,
      model: config.llm.model,
      baseUrl: config.llm.baseUrl,
      timeoutMs: config.llm.timeoutSeconds * 1000,
    });

  const verification = new Verification(
    store,
    {
      pepper: config.codePepper,
      ttlMs: config.limits.codeTtlMinutes * 60_000,
      maxAttempts: config.limits.maxCodeAttempts,
      ...(deps.randomInt && { randomInt: deps.randomInt }),
    },
    clock,
  );
  const limits = new Limits(store, config.limits, clock);
  const texts = new TextService({
    messenger,
    store,
    limits,
    verification,
    templates: config.templates,
    verificationParams: config.verificationParams,
    businessName: config.businessName,
    linkBaseUrl: config.linkBaseUrl,
    linkSecret: config.linkSecret,
    linkTtlMs: config.linkTtlMinutes * 60_000,
    clock,
    log,
    ...(deps.sleep && { sleep: deps.sleep }),
  });
  const tools = new ToolBox({ store, texts, verification });

  return {
    config,
    store,
    clock,
    log,
    verification,
    limits,
    texts,
    tools,
    llm,
    messenger,
    systemPrompt: buildPrompt(config),
    greeting: buildGreeting(config),
    close: () => store.close(),
  };
}
