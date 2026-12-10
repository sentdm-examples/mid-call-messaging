import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { seedDemoCustomers } from '../src/customers';
import { type Messenger, MessengerError, type TextAccepted, type TextRequest, type TextStatus } from '../src/messenger-types';
import { startStatusPoller } from '../src/status-poller';
import type { Store } from '../src/store';
import { TestClock } from './helpers';
import { openTestStore } from './store-open';

const MINUTE = 60_000;

/** Answers status reads from a table. A read can be held open, or made to fail. */
class StatusMessenger implements Messenger {
  readonly reads: string[] = [];
  readonly answers = new Map<string, TextStatus | Error>();
  inflight = 0;
  maxInflight = 0;
  /** Runs inside each read, before the answer. */
  onRead: ((messageId: string) => Promise<void> | void) | null = null;

  async sendText(_request: TextRequest): Promise<TextAccepted> {
    throw new Error('The poller never sends.');
  }

  async textStatus(messageId: string): Promise<TextStatus> {
    this.reads.push(messageId);
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      await this.onRead?.(messageId);
      const answer = this.answers.get(messageId) ?? { status: 'queued', price: null, reason: null };
      if (answer instanceof Error) throw answer;
      return answer;
    } finally {
      this.inflight--;
    }
  }
}

let store: Store;
let clock: TestClock;
let messenger: StatusMessenger;
let logs: string[];
let counter = 0;

beforeEach(async () => {
  store = await openTestStore();
  await seedDemoCustomers(store);
  clock = new TestClock();
  messenger = new StatusMessenger();
  logs = [];
  await store.startCall({ id: 'call_poll', sessionId: 's', callerMasked: null }, clock.now());
});

/** A text that Sent accepted `ageMs` ago. */
const accepted = async (ageMs = 0, status = 'accepted'): Promise<string> => {
  const key = `mcm-call_poll-code-${++counter}`;
  const messageId = `msg_poll_${counter}`;
  await store.beginText({ callId: 'call_poll', kind: 'code', linkKind: null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: key }, clock.now() - ageMs);
  await store.finishText(key, { status, messageId });
  return messageId;
};

const statusOf = async (messageId: string) => (await store.getCall('call_poll'))?.texts.find((text) => text.messageId === messageId);
const poller = (extra: Partial<Parameters<typeof startStatusPoller>[0]> = {}) =>
  startStatusPoller({ store, messenger, clock: clock.now, log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) }, intervalMs: 3_600_000, ...extra });
const answer = (messageId: string, status: string, price: number | null = null, reason: string | null = null) => messenger.answers.set(messageId, { status, price, reason });

describe('the store side', () => {
  test('pendingTexts lists texts with a message id that are not final and young enough, oldest first, up to the limit', async () => {
    const delivered = await accepted(0, 'DELIVERED');
    const blocked = await accepted(0, 'blocked');
    const old = await accepted(20 * MINUTE);
    const first = await accepted(5 * MINUTE);
    const second = await accepted(1 * MINUTE, 'sent');
    await store.beginText({ callId: 'call_poll', kind: 'code', linkKind: null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: 'mcm-call_poll-code-none' }, clock.now());
    const ids = (await store.pendingTexts(clock.now() - 15 * MINUTE, 20)).map((text) => text.messageId);
    assert.deepEqual(ids, [first, second]);
    assert.ok(![delivered, blocked, old].some((id) => ids.includes(id)));
    assert.deepEqual((await store.pendingTexts(clock.now() - 15 * MINUTE, 1)).map((text) => text.messageId), [first]);
    assert.deepEqual((await store.pendingTexts(clock.now() - 15 * MINUTE, 20)).map((text) => text.status), ['accepted', 'sent']);
  });

  test('every final status keeps a text out of the list, in any letter case', async () => {
    for (const status of ['delivered', 'READ', 'Failed', 'undelivered', 'rejected', 'BLOCKED', 'cancelled']) await accepted(0, status);
    assert.deepEqual(await store.pendingTexts(0, 20), []);
  });
});

describe('the poller', () => {
  test('moves a queued text to delivered with its price, and stops asking once it is final', async () => {
    const id = await accepted(0, 'queued');
    answer(id, 'sent');
    const poll = poller();
    await poll.tick();
    assert.equal((await statusOf(id))?.status, 'sent');
    answer(id, 'delivered', 0.0075);
    await poll.tick();
    assert.equal((await statusOf(id))?.status, 'delivered');
    assert.equal((await statusOf(id))?.price, 0.0075);
    await poll.tick();
    await poll.tick();
    assert.equal(messenger.reads.length, 2, 'a final text is not read again');
    poll.stop();
  });

  test('records the reason of a failed text', async () => {
    const id = await accepted();
    answer(id, 'failed', null, 'DELIVERY_004: sender not active');
    const poll = poller();
    await poll.tick();
    assert.equal((await statusOf(id))?.status, 'failed');
    assert.equal((await statusOf(id))?.reason, 'DELIVERY_004: sender not active');
    poll.stop();
  });

  test('ignores texts older than the age limit, which can be set', async () => {
    const old = await accepted(16 * MINUTE);
    const fresh = await accepted(14 * MINUTE);
    const poll = poller();
    await poll.tick();
    assert.deepEqual(messenger.reads, [fresh]);
    poll.stop();

    messenger.reads.length = 0;
    const short = poller({ maxAgeMs: 10 * MINUTE });
    await short.tick();
    assert.deepEqual(messenger.reads, [], 'both are older than ten minutes now');
    assert.equal((await statusOf(old))?.status, 'accepted');
    short.stop();
  });

  test('reads at most 20 texts in a tick, oldest first', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 25; index++) ids.push(await accepted((25 - index) * 1000));
    const poll = poller({ concurrency: 1 });
    await poll.tick();
    assert.deepEqual(messenger.reads, ids.slice(0, 20));
    poll.stop();
  });

  test('survives a messenger that throws, reads the other texts, and logs one redacted line per text per minute', async () => {
    const broken = await accepted(2000);
    const fine = await accepted(1000);
    messenger.answers.set(broken, new MessengerError('unavailable', 'Sent did not answer for +14155550111 code 482915', { ambiguous: true }));
    answer(fine, 'delivered');
    const poll = poller();
    await poll.tick();
    await poll.tick();
    assert.equal((await statusOf(fine))?.status, 'delivered');
    assert.equal((await statusOf(broken))?.status, 'accepted');
    assert.equal(logs.length, 1, 'the second failure within a minute is not logged again');
    assert.match(logs[0] ?? '', /Could not read the delivery status of a text \(unavailable\)/);
    clock.advance(MINUTE + 1);
    await poll.tick();
    assert.equal(logs.length, 2);
    poll.stop();
  });

  test('an error that is not a messenger error is survived too, and no line holds a message id, a number or a long digit run', async () => {
    const id = await accepted();
    messenger.answers.set(id, new TypeError('socket 123456789 closed for +14155550111'));
    const poll = poller();
    await poll.tick();
    assert.equal(logs.length, 1);
    assert.ok(!logs[0]?.includes(id) && !/\d{5,}/.test(logs[0] ?? '') && !logs[0]?.includes('+1415'), logs[0]);
    poll.stop();
  });

  test('a read that takes too long counts as a failure and does not hold the loop', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stuck = await accepted(2000);
    const fine = await accepted(1000);
    messenger.onRead = (messageId) => (messageId === stuck ? new Promise<void>(() => undefined) : undefined);
    answer(fine, 'delivered');
    const poll = poller({ readTimeoutMs: 20, concurrency: 1 });
    const running = poll.tick();
    // The stuck read starts after the store answers, so wait until it is open and its timeout is armed.
    while (!messenger.reads.includes(stuck)) await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(20);
    await running;
    assert.equal((await statusOf(fine))?.status, 'delivered');
    assert.equal(logs.length, 1);
    poll.stop();
  });

  test('a late read that says sent does not move a text back from delivered', async () => {
    const id = await accepted(0, 'queued');
    // The delivery webhook arrives while the read is on its way, and the read then answers with an older status.
    messenger.onRead = async () => {
      await store.recordTextStatus(id, 'DELIVERED', 0.01, null);
    };
    answer(id, 'sent');
    const poll = poller();
    await poll.tick();
    assert.equal((await statusOf(id))?.status, 'DELIVERED');
    assert.equal((await statusOf(id))?.price, 0.01);
    poll.stop();
  });

  test('never has more reads open than the concurrency limit', async () => {
    for (let i = 0; i < 9; i++) await accepted(i * 1000);
    messenger.onRead = () => new Promise<void>((resolve) => setImmediate(resolve));
    const poll = poller({ concurrency: 3 });
    await poll.tick();
    assert.equal(messenger.reads.length, 9);
    assert.equal(messenger.maxInflight, 3);

    const again = new StatusMessenger();
    again.onRead = messenger.onRead;
    const narrow = startStatusPoller({ store, messenger: again, clock: clock.now, concurrency: 1, intervalMs: 3_600_000 });
    await narrow.tick();
    assert.equal(again.maxInflight, 1);
    poll.stop();
    narrow.stop();
  });

  test('ticks do not overlap: a tick that is running is shared, and the next one starts after it', async () => {
    await accepted();
    const gate = Promise.withResolvers<void>();
    messenger.onRead = () => gate.promise;
    const poll = poller();
    const first = poll.tick();
    const second = poll.tick();
    assert.equal(first, second);
    while (messenger.reads.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(messenger.reads.length, 1);
    gate.resolve();
    await first;
    messenger.onRead = null;
    await poll.tick();
    assert.equal(messenger.reads.length, 2, 'a new tick reads again');
    poll.stop();
  });

  test('runs by itself every interval until it is stopped', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    await accepted();
    const poll = poller({ intervalMs: 1000 });
    t.mock.timers.tick(1000);
    await poll.tick();
    assert.equal(messenger.reads.length, 1, 'the interval started a tick, and the manual tick shared it');
    t.mock.timers.tick(1000);
    await poll.tick();
    assert.equal(messenger.reads.length, 2);
    poll.stop();
    t.mock.timers.tick(5000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(messenger.reads.length, 2, 'nothing runs after stop');
  });
});
