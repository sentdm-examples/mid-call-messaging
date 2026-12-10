import { type Messenger, MessengerError, type TextStatus } from './messenger-types';
import { type Clock, type Logger, redactDigits, type Store, systemClock } from './store';

export interface StatusPollerDeps {
  store: Store;
  messenger: Messenger;
  clock?: Clock;
  log?: Logger;
  /** How often to look for texts whose delivery is not known yet. Default 5 seconds. */
  intervalMs?: number;
  /** Texts older than this are left alone. Default 15 minutes. */
  maxAgeMs?: number;
  /** How many status reads run at once. Default 3. */
  concurrency?: number;
  /** How long one status read may take. Default 10 seconds. */
  readTimeoutMs?: number;
}

export interface StatusPoller {
  stop(): void;
  /** Reads the status of every text that is not final once. A tick that is already running is returned, not started again. */
  tick(): Promise<void>;
}

const BATCH = 20;
const LOG_EVERY_MS = 60_000;

/** Fails when the read takes longer than the budget, so one slow text cannot hold the loop. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new MessengerError('unavailable', 'The status read took too long.', { ambiguous: true })), ms);
  timer.unref();
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/**
 * Asks Sent for the delivery status of recent texts, for a runner that no webhook can reach. Statuses go through the
 * same forward-only rule as the webhook, so a late read never moves a final status back.
 */
export function createStatusPoller(deps: StatusPollerDeps): StatusPoller {
  const { store, messenger } = deps;
  const clock = deps.clock ?? systemClock;
  const log = deps.log;
  const maxAgeMs = deps.maxAgeMs ?? 15 * 60_000;
  const concurrency = Math.max(1, deps.concurrency ?? 3);
  const readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  const loggedAt = new Map<string, number>();
  let running: Promise<void> | null = null;

  const complain = (messageId: string, error: unknown) => {
    const now = clock();
    const last = loggedAt.get(messageId);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    loggedAt.set(messageId, now);
    const kind = error instanceof MessengerError ? error.kind : 'unknown';
    log?.warn(redactDigits(`Could not read the delivery status of a text (${kind}).`));
  };

  const readOne = async (messageId: string) => {
    let status: TextStatus;
    try {
      status = await withTimeout(messenger.textStatus(messageId), readTimeoutMs);
    } catch (error) {
      complain(messageId, error);
      return;
    }
    try {
      await store.recordTextStatus(messageId, status.status, status.price, status.reason);
    } catch {
      complain(messageId, undefined);
    }
  };

  const run = async () => {
    const now = clock();
    for (const [id, at] of loggedAt) if (now - at >= LOG_EVERY_MS) loggedAt.delete(id);
    let pending: { messageId: string }[];
    try {
      pending = await store.pendingTexts(now - maxAgeMs, BATCH);
    } catch {
      log?.warn('Could not list the texts whose delivery is unknown.');
      return;
    }
    let next = 0;
    const worker = async () => {
      while (next < pending.length) {
        const item = pending[next++];
        if (item) await readOne(item.messageId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  };

  const tick = (): Promise<void> => {
    if (!running) running = run().finally(() => (running = null));
    return running;
  };

  return { tick, stop: () => undefined };
}

/** The poller with a timer: it reads on its own every few seconds until `stop()`. */
export function startStatusPoller(deps: StatusPollerDeps): StatusPoller {
  const poller = createStatusPoller(deps);
  const timer = setInterval(() => void poller.tick(), deps.intervalMs ?? 5000);
  timer.unref();
  return { tick: poller.tick, stop: () => clearInterval(timer) };
}

/** Seconds after a call ends at which the texts of the call are read again, when no timer is running. */
export const AFTER_CALL_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

/**
 * A short sequence of reads for a host that runs no timer: wait, read, wait, read. It lets the delivery of the texts
 * of a call that just ended show up without a webhook. The caller keeps the host alive until it settles.
 */
export async function pollAfterCall(poller: Pick<StatusPoller, 'tick'>, options: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (const delay of options.delaysMs ?? AFTER_CALL_DELAYS_MS) {
    await sleep(delay);
    await poller.tick();
  }
}
