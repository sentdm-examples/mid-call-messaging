import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { buildLink, verifyBillToken } from '../src/links';
import { MessengerError } from '../src/messenger-types';
import { createHarness, ELENA, type Harness, startCall, TOM } from './helpers';

let h: Harness;
let callId: string;

beforeEach(async () => {
  h = await createHarness();
  callId = await startCall(h);
});

const rejected = () => new MessengerError('rejected', 'Sent rejected the request', { code: 'VALIDATION_008' });
const timeout = () => new MessengerError('unavailable', 'Sent did not answer in time', { ambiguous: true });

describe('sendCode', () => {
  test('texts a 6 digit code to the number on file under a numbered idempotency key', async () => {
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.deepEqual(outcome, { kind: 'sent', lastTwo: '11' });
    assert.equal(h.messenger.sent.length, 1);
    const request = h.messenger.sent[0];
    assert.equal(request?.to, ELENA.phone);
    assert.equal(request?.template, 'verification_code');
    assert.match(request?.parameters.code ?? '', /^\d{6}$/);
    assert.equal(request?.idempotencyKey, `mcm-${callId}-code-1`);
  });

  test('uses the template and variable names from the config', async () => {
    h = await createHarness({ env: { TEMPLATE_VERIFICATION_CODE: 'otp_login', VERIFICATION_PARAM: 'otp' } });
    callId = await startCall(h);
    await h.services.texts.sendCode(callId, ELENA.id);
    assert.equal(h.messenger.sent[0]?.template, 'otp_login');
    assert.match(h.messenger.sent[0]?.parameters.otp ?? '', /^\d{6}$/);
  });

  test('the code reaches the messenger and nothing else: not the store, the log or the outcome', async () => {
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    const code = h.messenger.lastCode() ?? '';
    assert.ok(code);
    const call = await h.store.getCall(callId);
    for (const place of [JSON.stringify(call), h.logs.join('\n'), JSON.stringify(outcome)]) assert.ok(!place.includes(code));
    assert.equal(call?.texts[0]?.toMasked, '+1415***0111');
    assert.ok(!JSON.stringify(call).includes(ELENA.phone));
    assert.deepEqual(call?.events.map((event) => event.kind), ['code_sent']);
  });

  test('a second code gets the next key, and only the newest code verifies', async () => {
    await h.services.texts.sendCode(callId, ELENA.id);
    const first = h.messenger.lastCode() ?? '';
    await h.services.texts.sendCode(callId, ELENA.id);
    const second = h.messenger.lastCode() ?? '';
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`, `mcm-${callId}-code-2`]);
    if (first !== second) assert.equal((await h.services.verification.check(callId, first)).kind, 'wrong');
    assert.equal((await h.services.verification.check(callId, second)).kind, 'verified');
  });

  test('refuses a fourth code on one call and a fourth code to one number in an hour, and sends nothing', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'sent');
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'refused', reason: 'call_codes' });
    assert.equal(h.messenger.sent.length, 3);

    const other = await startCall(h);
    assert.deepEqual(await h.services.texts.sendCode(other, ELENA.id), { kind: 'refused', reason: 'number_codes' });
    assert.equal(h.messenger.sent.length, 3);
    h.clock.advance(3_600_000);
    assert.equal((await h.services.texts.sendCode(other, ELENA.id)).kind, 'sent');
  });

  test('is refused after a lockout and after the caller is verified', async () => {
    await h.services.texts.sendCode(callId, ELENA.id);
    await h.services.verification.check(callId, h.messenger.lastCode() ?? '');
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'refused', reason: 'verified' });

    const locked = await startCall(h);
    await h.services.texts.sendCode(locked, ELENA.id);
    for (let i = 0; i < 3; i++) await h.services.verification.check(locked, '000000');
    assert.deepEqual(await h.services.texts.sendCode(locked, ELENA.id), { kind: 'refused', reason: 'locked' });
  });

  test('an unknown customer id is refused', async () => {
    assert.deepEqual(await h.services.texts.sendCode(callId, 'cus_missing'), { kind: 'refused', reason: 'unknown_customer' });
    assert.equal(h.messenger.sent.length, 0);
  });
});

describe('failed sends', () => {
  test('an ambiguous failure is retried under the same key with the same code, and the number is not texted twice by Sent', async () => {
    h.messenger.outcomes = [timeout(), timeout()];
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.equal(outcome.kind, 'sent');
    assert.equal(h.messenger.sent.length, 3);
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`]);
    assert.equal(new Set(h.messenger.sent.map((request) => request.parameters.code)).size, 1);
    assert.deepEqual(h.sleeps, [300, 600]);
    const row = (await h.store.getCall(callId))?.texts[0];
    assert.equal(row?.attempts, 3);
    assert.equal(row?.status, 'accepted');
    assert.equal((await h.services.verification.check(callId, h.messenger.lastCode() ?? '')).kind, 'verified');
  });

  test('when every try is ambiguous the outcome stays unconfirmed, the key is kept, and the next code takes the next key', async () => {
    h.messenger.outcomes = [timeout(), timeout(), timeout()];
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'unconfirmed', lastTwo: '11' });
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`]);
    assert.equal((await h.store.getCall(callId))?.texts[0]?.status, 'unconfirmed');
    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'sent');
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`, `mcm-${callId}-code-2`]);
  });

  test('a definite rejection is not retried, voids the code, and the next send uses a new key', async () => {
    h.messenger.outcomes = [rejected()];
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.deepEqual(outcome, { kind: 'failed', cause: 'rejected' });
    assert.equal(h.messenger.sent.length, 1);
    assert.equal(h.sleeps.length, 0);
    const failedCode = h.messenger.lastCode() ?? '';
    assert.equal((await h.services.verification.check(callId, failedCode)).kind, 'none', 'a code that was never sent cannot verify');
    const row = (await h.store.getCall(callId))?.texts[0];
    assert.equal(row?.status, 'failed');
    assert.match(row?.reason ?? '', /VALIDATION_008/);

    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'sent');
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`, `mcm-${callId}-code-2`]);
  });

  test('a rejected code text does not use up one of the three codes', async () => {
    h.messenger.outcomes = [rejected(), rejected()];
    await h.services.texts.sendCode(callId, ELENA.id);
    await h.services.texts.sendCode(callId, ELENA.id);
    for (let i = 0; i < 3; i++) assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'sent', `code ${i + 1}`);
    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'refused');
  });

  test('a failure that is not a MessengerError counts as unconfirmed, and nothing throws to the caller', async () => {
    h.messenger.outcomes = [new Error('socket hang up'), new Error('socket hang up'), new Error('socket hang up')];
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.equal(outcome.kind, 'unconfirmed');
  });

  test('a call that is not in the store ends as a failure, not an exception', async () => {
    const outcome = await h.services.texts.sendCode('call_not_started', ELENA.id);
    assert.deepEqual(outcome, { kind: 'failed', cause: 'internal' });
  });

  test('the number of tries across a failing provider is bounded per call', async () => {
    h.messenger.outcomes = Array.from({ length: 40 }, rejected);
    const kinds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const outcome = await h.services.texts.sendCode(callId, ELENA.id);
      kinds.push(outcome.kind === 'refused' ? outcome.reason : outcome.kind);
    }
    assert.ok(kinds.includes('call_sends'), kinds.join(','));
    assert.ok(h.messenger.sent.length <= 8);
  });
});


describe('internal failures before a send', () => {
  for (const method of ['countTexts', 'beginText'] as const) {
    test(`a code ${method} failure restores the earlier code and refundable limits`, async (t) => {
      let next = 100_000;
      h = await createHarness({ randomInt: () => next++ });
      callId = await startCall(h);
      await h.services.texts.sendCode(callId, ELENA.id);
      const first = h.messenger.lastCode() ?? '';
      const keys = [`call-code:${callId}`, `num-code:${ELENA.id}`];
      const before = await Promise.all(keys.map((key) => h.store.countRates(key, 3_600_000, h.clock.now())));
      t.mock.method(h.store, method, async () => { throw new Error('database unavailable'); });

      assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'failed', cause: 'internal' });
      assert.equal(h.messenger.sent.length, 1);
      assert.equal((await h.services.verification.check(callId, first)).kind, 'verified');
      assert.deepEqual(await Promise.all(keys.map((key) => h.store.countRates(key, 3_600_000, h.clock.now()))), before);
    });

    test(`a link ${method} failure returns its refundable limits`, async (t) => {
      t.mock.method(h.store, method, async () => { throw new Error('database unavailable'); });
      assert.deepEqual(await h.services.texts.sendLink(callId, TOM.id, 'outage_status'), { kind: 'failed', cause: 'internal' });
      assert.equal(h.messenger.sent.length, 0);
      for (const key of [`call-link:${callId}`, `num-link:${TOM.id}`]) {
        assert.equal(await h.store.countRates(key, 3_600_000, h.clock.now()), 0);
      }
    });
  }

  test('a failure while issuing a code returns its refundable limits', async (t) => {
    t.mock.method(h.services.verification, 'issue', async () => { throw new Error('database unavailable'); });
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'failed', cause: 'internal' });
    for (const key of [`call-code:${callId}`, `num-code:${ELENA.id}`]) {
      assert.equal(await h.store.countRates(key, 3_600_000, h.clock.now()), 0);
    }
  });

  test('a write failure after a request starts keeps the new code and its places', async (t) => {
    t.mock.method(h.store, 'finishText', async () => { throw new Error('database unavailable'); });
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'failed', cause: 'internal' });
    assert.equal(h.messenger.sent.length, 1);
    assert.equal(await h.store.countRates(`call-code:${callId}`, 3_600_000, h.clock.now()), 1);
    assert.equal((await h.services.verification.check(callId, h.messenger.lastCode() ?? '')).kind, 'verified');
  });

  test('a cleanup failure does not prevent releasing the other resource', async (t) => {
    t.mock.method(h.store, 'countTexts', async () => { throw new Error('database unavailable'); });
    t.mock.method(h.services.verification, 'void', async () => { throw new Error('database unavailable'); });
    assert.deepEqual(await h.services.texts.sendCode(callId, ELENA.id), { kind: 'failed', cause: 'internal' });
    assert.equal(await h.store.countRates(`call-code:${callId}`, 3_600_000, h.clock.now()), 0);
    assert.ok(h.logs.includes('Cleanup after an unsent text failed.'));
  });

  test('a link write failure after a request starts keeps its places', async (t) => {
    t.mock.method(h.store, 'finishText', async () => { throw new Error('database unavailable'); });
    assert.deepEqual(await h.services.texts.sendLink(callId, TOM.id, 'outage_status'), { kind: 'failed', cause: 'internal' });
    assert.equal(h.messenger.sent.length, 1);
    assert.equal(await h.store.countRates(`call-link:${callId}`, 3_600_000, h.clock.now()), 1);
  });

  test('an ambiguous send keeps the code and its refundable limits', async () => {
    h.messenger.outcomes = [timeout(), timeout(), timeout()];
    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'unconfirmed');
    assert.equal(await h.store.countRates(`call-code:${callId}`, 3_600_000, h.clock.now()), 1);
    assert.equal((await h.services.verification.check(callId, h.messenger.lastCode() ?? '')).kind, 'verified');
  });
});

describe('sendLink', () => {
  test('the outage link needs only the account, and goes to the number on file with the four template variables', async () => {
    const outcome = await h.services.texts.sendLink(callId, TOM.id, 'outage_status');
    assert.deepEqual(outcome, { kind: 'sent', lastTwo: '22' });
    const request = h.messenger.sent[0];
    assert.equal(request?.to, TOM.phone);
    assert.equal(request?.template, 'account_link');
    assert.equal(request?.idempotencyKey, `mcm-${callId}-link-outage_status-1`);
    assert.deepEqual(request?.parameters, {
      customer_name: 'Tom',
      link_label: 'outage status page',
      business_name: 'Brightline Fiber',
      link: buildLink('outage_status', TOM, { ...h.config, linkTtlMs: h.config.linkTtlMinutes * 60_000 }, h.clock.now()),
    });
  });

  test('the bill link is refused before verification and sends nothing, whoever asks', async () => {
    assert.deepEqual(await h.services.texts.sendLink(callId, ELENA.id, 'bill'), { kind: 'refused', reason: 'not_verified' });
    assert.equal(h.messenger.sent.length, 0);
    await h.services.texts.sendCode(callId, ELENA.id);
    assert.deepEqual(await h.services.texts.sendLink(callId, ELENA.id, 'bill'), { kind: 'refused', reason: 'not_verified' }, 'a sent code is not a verified caller');
    await h.services.verification.check(callId, '000000');
    assert.deepEqual(await h.services.texts.sendLink(callId, ELENA.id, 'bill'), { kind: 'refused', reason: 'not_verified' }, 'a wrong code is not a verified caller');
    assert.equal(h.messenger.sent.filter((request) => request.template === 'account_link').length, 0);
  });

  test('the bill link is sent after a correct code', async () => {
    await h.services.texts.sendCode(callId, ELENA.id);
    await h.services.verification.check(callId, h.messenger.lastCode() ?? '');
    assert.equal((await h.services.texts.sendLink(callId, ELENA.id, 'bill')).kind, 'sent');
    const link = h.messenger.sent.at(-1);
    assert.equal(link?.parameters.link_label, 'bill summary');
    const sentLink = new URL(link?.parameters.link ?? '');
    assert.equal(sentLink.pathname, '/billing');
    assert.deepEqual([...sentLink.searchParams.keys()], ['t']);
  });

  test('the bill link carries a token for the right customer that expires after LINK_TTL_MINUTES, counted from the send on the injected clock', async () => {
    const custom = await createHarness({ env: { LINK_TTL_MINUTES: '10' } });
    const call = await startCall(custom);
    await custom.services.texts.sendCode(call, TOM.id);
    custom.services.verification.check(call, custom.messenger.lastCode() ?? '');
    custom.clock.advance(60_000);
    const sentAt = custom.clock.now();
    assert.equal((await custom.services.texts.sendLink(call, TOM.id, 'bill')).kind, 'sent');
    const token = new URL(custom.messenger.sent.at(-1)?.parameters.link ?? '').searchParams.get('t') ?? '';
    const secret = custom.config.linkSecret;
    assert.deepEqual(verifyBillToken(token, secret, sentAt), { customerId: TOM.id });
    assert.deepEqual(verifyBillToken(token, secret, sentAt + 10 * 60_000 - 1000), { customerId: TOM.id });
    assert.equal(verifyBillToken(token, secret, sentAt + 10 * 60_000), null);
    assert.notDeepEqual(verifyBillToken(token, secret, sentAt), { customerId: ELENA.id });
  });

  test('the outage link carries no token and nothing about the caller', async () => {
    assert.equal((await h.services.texts.sendLink(callId, ELENA.id, 'outage_status')).kind, 'sent');
    const url = new URL(h.messenger.sent.at(-1)?.parameters.link ?? '');
    assert.equal(url.search, '');
  });

  test('is capped at three links per call, and each link of a kind gets the next key', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await h.services.texts.sendLink(callId, ELENA.id, 'outage_status')).kind, 'sent');
    assert.deepEqual(await h.services.texts.sendLink(callId, ELENA.id, 'outage_status'), { kind: 'refused', reason: 'call_links' });
    assert.deepEqual(h.messenger.uniqueKeys, [1, 2, 3].map((n) => `mcm-${callId}-link-outage_status-${n}`));
  });

  test('a definite rejection frees the place and the next try takes the next key', async () => {
    h.messenger.outcomes = [rejected()];
    assert.equal((await h.services.texts.sendLink(callId, ELENA.id, 'outage_status')).kind, 'failed');
    assert.equal((await h.services.texts.sendLink(callId, ELENA.id, 'outage_status')).kind, 'sent');
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-link-outage_status-1`, `mcm-${callId}-link-outage_status-2`]);
  });

  test('the timeline records each send with a masked number', async () => {
    await h.services.texts.sendLink(callId, ELENA.id, 'outage_status');
    const event = (await h.store.getCall(callId))?.events.at(-1);
    assert.equal(event?.kind, 'link_sent');
    assert.deepEqual(event?.detail, { linkKind: 'outage_status', to: '+1415***0111', outcome: 'sent' });
  });
});

describe('a verified caller and a failed resend', () => {
  test('a code used for one account does not open the bill link for another account on the same call', async () => {
    await h.services.texts.sendCode(callId, ELENA.id);
    await h.services.verification.check(callId, h.messenger.lastCode() ?? '');
    assert.deepEqual(await h.services.texts.sendLink(callId, TOM.id, 'bill'), { kind: 'refused', reason: 'not_verified' });
    assert.equal(h.messenger.sent.filter((request) => request.template === 'account_link').length, 0);
  });

  test('when a resend is rejected, the code that was already sent still works', async () => {
    await h.services.texts.sendCode(callId, ELENA.id);
    const delivered = h.messenger.lastCode() ?? '';
    h.messenger.outcomes = [rejected()];
    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'failed');
    assert.equal((await h.services.verification.check(callId, delivered)).kind, 'verified');
  });

  test('link texts to one number are capped per hour across calls', async () => {
    for (let i = 0; i < 2; i++) {
      const call = await startCall(h);
      for (let n = 0; n < 3; n++) assert.equal((await h.services.texts.sendLink(call, ELENA.id, 'outage_status')).kind, 'sent');
    }
    const third = await startCall(h);
    assert.deepEqual(await h.services.texts.sendLink(third, ELENA.id, 'outage_status'), { kind: 'refused', reason: 'number_links' });
    h.clock.advance(3_600_000);
    assert.equal((await h.services.texts.sendLink(third, ELENA.id, 'outage_status')).kind, 'sent');
  });
});

describe('a slow Sent', () => {
  test('stops retrying once the time budget is spent, so the caller is not left waiting', async () => {
    h.messenger.onSend = () => h.clock.advance(9_000);
    h.messenger.outcomes = [timeout(), timeout(), timeout()];
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.equal(outcome.kind, 'unconfirmed');
    assert.equal(h.messenger.sent.length, 2, 'the third try was not started');
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${callId}-code-1`]);
  });
});

describe('a template that names the code more than once', () => {
  test('the same code is sent under every listed name, and only the code and the link are ever sent as parameters', async () => {
    h = await createHarness({ env: { VERIFICATION_PARAM: 'code,verificationCode,var_2' } });
    callId = await startCall(h);
    assert.equal((await h.services.texts.sendCode(callId, ELENA.id)).kind, 'sent');
    const parameters = h.messenger.sent[0]?.parameters ?? {};
    assert.deepEqual(Object.keys(parameters), ['code', 'verificationCode', 'var_2']);
    assert.match(parameters.code ?? '', /^\d{6}$/);
    assert.equal(parameters.verificationCode, parameters.code);
    assert.equal(parameters.var_2, parameters.code);
    assert.equal((await h.services.verification.check(callId, parameters.var_2 ?? '')).kind, 'verified');
  });

  test('a retry sends the same list under the same key, and the code stays out of the store, the log and the outcome', async () => {
    h = await createHarness({ env: { VERIFICATION_PARAM: 'code,verificationCode,var_2' } });
    callId = await startCall(h);
    h.messenger.outcomes = [timeout(), new MessengerError('rejected', "Sent rejected the request: 'var_2' is required", { code: 'VALIDATION_004' })];
    const outcome = await h.services.texts.sendCode(callId, ELENA.id);
    assert.deepEqual(outcome, { kind: 'failed', cause: 'rejected' });
    assert.equal(h.messenger.sent.length, 2);
    assert.deepEqual(h.messenger.sent[1]?.parameters, h.messenger.sent[0]?.parameters);
    const code = h.messenger.lastCode() ?? '';
    const everywhere = [JSON.stringify(await h.store.getCall(callId)), h.logs.join('\n'), JSON.stringify(outcome)].join('\n');
    assert.ok(code !== '' && !everywhere.includes(code));
    assert.match(JSON.stringify((await h.store.getCall(callId))?.texts[0]), /VALIDATION_004/);
  });
});
