import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { signBody, signedHeaders } from '../scripts/sign';
import { createApi, MAX_BODY_BYTES } from '../src/api';
import { createBillToken } from '../src/links';
import { MessengerError } from '../src/messenger-types';
import { ELENA, TOM } from './helpers';
import { ADMIN_PASSWORD, messageEvent, ORIGIN, recordCall, VOICE_NUMBER, WEBHOOK_SECRET, type WebHarness, webHarness } from './web-helpers';

const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

const ADMIN_GETS = ['/api/admin/summary', '/api/admin/calls', '/api/admin/calls/call_dash_1', '/api/admin/readiness', '/api/admin/web-call'];
const ADMIN_POSTS = ['/api/admin/web-call/token', '/api/admin/texts/1/refresh'];

describe('health and errors', () => {
  test('GET /healthz answers without a sign in', async () => {
    const h = await webHarness();
    const response = await h.call('/healthz');
    assert.equal(response.status, 200);
    assert.deepEqual(await body(response), { ok: true });
  });

  test('an unknown path is a JSON 404 and a wrong method is a 405 that lists the allowed method', async () => {
    const h = await webHarness();
    const missing = await h.call('/api/nothing');
    assert.equal(missing.status, 404);
    assert.deepEqual(await body(missing), { error: 'Not found.', code: 'not_found' });
    const wrong = await h.call('/api/login');
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), 'POST');
    assert.equal((await h.call('/healthz', { method: 'POST' })).status, 405);
  });

  test('an unexpected failure is a 500 with no stack and no message, and it is logged without the message', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    h.store.listCalls = async () => {
      throw new Error('secret boom at /srv/app/src/store.ts:12');
    };
    const response = await h.call('/api/admin/calls', { cookie });
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { error: 'Something went wrong on the server. Check the server log.', code: 'internal' });
    assert.doesNotMatch(text, /boom|store\.ts|\bat\b.*:\d+/);
    assert.ok(h.logs.every((line) => !line.includes('boom')));
  });

  test('every error body has an error and a code', async () => {
    const h = await webHarness();
    for (const [path, init] of [
      ['/api/admin/summary', {}],
      ['/api/nope', {}],
      ['/api/login', { method: 'POST', origin: 'https://evil.example' }],
      ['/api/login', { method: 'POST', raw: '{' }],
    ] as const) {
      const response = await h.call(path, init);
      const data = await body(response);
      assert.ok(response.status >= 400, path);
      assert.equal(typeof data.error, 'string', path);
      assert.equal(typeof data.code, 'string', path);
    }
  });
});

describe('admin routes need a sign in', () => {
  test('every admin route answers 401 without the cookie', async () => {
    const h = await webHarness();
    await recordCall(h);
    for (const path of ADMIN_GETS) {
      const response = await h.call(path);
      assert.equal(response.status, 401, path);
      assert.equal((await body(response)).code, 'unauthorized', path);
    }
    for (const path of ADMIN_POSTS) assert.equal((await h.call(path, { method: 'POST' })).status, 401, path);
    assert.equal(h.sent.calls, 0, 'Sent was not asked on behalf of a visitor who is not signed in');
  });

  test('a cookie that was not issued by this server is refused', async () => {
    const h = await webHarness();
    for (const cookie of ['mcm_admin_session=9999999999.forged', 'mcm_admin_session=', 'other=1']) {
      assert.equal((await h.call('/api/admin/summary', { cookie })).status, 401, cookie);
    }
  });

  test('after signing in, the routes answer', async () => {
    const h = await webHarness();
    await recordCall(h);
    const cookie = await h.signIn();
    for (const path of ADMIN_GETS) assert.equal((await h.call(path, { cookie })).status, 200, path);
  });

  test('the session endpoint tells the page whether to show the login', async () => {
    const h = await webHarness();
    assert.deepEqual(await body(await h.call('/api/session')), { required: true, signedIn: false });
    const cookie = await h.signIn();
    assert.deepEqual(await body(await h.call('/api/session', { cookie })), { required: true, signedIn: true });
    const open = await webHarness({ ADMIN_PASSWORD: '' });
    assert.deepEqual(await body(await open.call('/api/session')), { required: false, signedIn: true });
    assert.equal((await open.call('/api/admin/summary')).status, 200);
  });

  test('logout expires the cookie', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    const response = await h.call('/api/logout', { method: 'POST', cookie });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  });
});

describe('login', () => {
  test('a wrong password is 401 and sets no cookie', async () => {
    const h = await webHarness();
    const response = await h.call('/api/login', { method: 'POST', body: { password: 'wrong' } });
    assert.equal(response.status, 401);
    assert.equal((await body(response)).code, 'bad_password');
    assert.equal(response.headers.get('set-cookie'), null);
  });

  test('a password that is not text is a wrong password, and an empty body is too', async () => {
    const h = await webHarness();
    assert.equal((await h.call('/api/login', { method: 'POST', body: { password: 12345 } })).status, 401);
    assert.equal((await h.call('/api/login', { method: 'POST' })).status, 401);
  });

  test('five wrong passwords lock the address, and the right one is refused until the window passes', async () => {
    const h = await webHarness();
    for (let n = 0; n < 5; n++) assert.equal((await h.call('/api/login', { method: 'POST', body: { password: `no ${n}` } })).status, 401);
    const locked = await h.call('/api/login', { method: 'POST', body: { password: ADMIN_PASSWORD } });
    assert.equal(locked.status, 429);
    assert.equal((await body(locked)).code, 'rate_limited');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    assert.equal(locked.headers.get('set-cookie'), null);
    assert.equal((await h.call('/api/login', { method: 'POST', body: { password: ADMIN_PASSWORD }, remote: '203.0.113.77' })).status, 200, 'another address can still sign in');
    h.clock.advance(5 * 60_000 + 1000);
    assert.equal((await h.call('/api/login', { method: 'POST', body: { password: ADMIN_PASSWORD } })).status, 200);
  });

  test('behind a proxy the lock follows the client address in X-Forwarded-For', async () => {
    const h = await webHarness({ TRUST_PROXY: '1' });
    const attempt = (forwarded: string, password: string) =>
      h.call('/api/login', { method: 'POST', body: { password }, headers: { 'x-forwarded-for': forwarded }, remote: '10.0.0.2' });
    for (let n = 0; n < 5; n++) assert.equal((await attempt(`198.51.100.${n}, 203.0.113.5`, 'no')).status, 401);
    assert.equal((await attempt('198.51.100.200, 203.0.113.5', ADMIN_PASSWORD)).status, 429, 'a made up leftmost address does not escape the lock');
    assert.equal((await attempt('198.51.100.200, 203.0.113.6', ADMIN_PASSWORD)).status, 200);
  });
});

describe('the origin check on state changing requests', () => {
  test('a POST from another site is refused, signed in or not, and nothing changes', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    for (const path of ['/api/login', '/api/logout', '/api/admin/web-call/token', '/api/admin/texts/1/refresh']) {
      const response = await h.call(path, { method: 'POST', cookie, origin: 'https://evil.example', body: { password: ADMIN_PASSWORD } });
      assert.equal(response.status, 403, path);
      assert.equal((await body(response)).code, 'bad_origin', path);
    }
    assert.equal(h.sent.minted.length, 0);
  });

  test('a browser that says the request is cross site is refused even without an Origin header', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    const response = await h.call('/api/admin/web-call/token', { method: 'POST', cookie, origin: null, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(response.status, 403);
  });

  test('the origin of the page itself works, and so does a tool that sends no Origin', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    assert.equal((await h.call('/api/admin/web-call/token', { method: 'POST', cookie, origin: ORIGIN })).status, 200);
    assert.equal((await h.call('/api/admin/web-call/token', { method: 'POST', cookie, origin: null })).status, 200);
  });

  test('the webhook is exempt, because Sent is a server and sends no Origin', async () => {
    const h = await webHarness();
    const response = await h.webhook(messageEvent('msg_none', 'delivered'));
    assert.equal(response.status, 200);
  });
});

describe('the size limit', () => {
  test('a body over the limit is 413, from the declared length or from the bytes received', async () => {
    const h = await webHarness();
    const big = JSON.stringify({ password: 'x'.repeat(MAX_BODY_BYTES) });
    assert.equal((await h.call('/api/login', { method: 'POST', raw: big })).status, 413);
    const declared = await h.call('/api/login', { method: 'POST', raw: '{}', headers: { 'content-length': String(MAX_BODY_BYTES + 1) } });
    assert.equal(declared.status, 413);
    assert.equal((await body(declared)).code, 'too_large');

    const chunk = new Uint8Array(8192).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const streamed = await h.api.handle(new Request(`${ORIGIN}/api/login`, { method: 'POST', headers: { host: 'localhost:8080', origin: ORIGIN }, body: stream, duplex: 'half' }), {});
    assert.equal(streamed.status, 413, 'a body with no length is cut off while it is read');
  });

  test('an oversized webhook is refused before the signature is checked and changes nothing', async () => {
    const h = await webHarness();
    const response = await h.webhook({}, { raw: JSON.stringify({ pad: 'x'.repeat(MAX_BODY_BYTES) }) });
    assert.equal(response.status, 413);
  });

  test('a body at the limit is still read', async () => {
    const h = await webHarness();
    const pad = ' '.repeat(MAX_BODY_BYTES - 20);
    const response = await h.call('/api/login', { method: 'POST', raw: `{"password":"x"}${pad}` });
    assert.equal(response.status, 401);
  });

  test('a body that is not JSON is a 400', async () => {
    const h = await webHarness();
    const response = await h.call('/api/login', { method: 'POST', raw: '{"password":' });
    assert.equal(response.status, 400);
    assert.equal((await body(response)).code, 'bad_json');
  });
});

describe('the Sent webhook', () => {
  test('a bad signature is 401 and a missing signature is 401', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    const wrongKey = await h.webhook(messageEvent(messageIds[1], 'delivered'), { secret: `whsec_${Buffer.from('some-other-key').toString('base64')}` });
    assert.equal(wrongKey.status, 401);
    assert.equal((await body(wrongKey)).code, 'bad_signature');
    const bare = await h.api.handle(new Request(`${ORIGIN}/webhooks/sent`, { method: 'POST', body: '{}' }), {});
    assert.equal(bare.status, 401);
    assert.equal((await h.store.getText(textIds[1]))?.status, 'accepted');
  });

  test('a body changed after signing is refused', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    const signed = JSON.stringify(messageEvent(messageIds[1], 'sent'));
    const altered = JSON.stringify(messageEvent(messageIds[1], 'delivered'));
    const tampered = await h.api.handle(new Request(`${ORIGIN}/webhooks/sent`, { method: 'POST', headers: signedHeaders(WEBHOOK_SECRET, signed, Math.floor(h.clock.time / 1000)), body: altered }), {});
    assert.equal(tampered.status, 401);
    assert.equal((await h.store.getText(textIds[1]))?.status, 'accepted');
  });

  test('a timestamp older than five minutes is refused', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    const old = await h.webhook(messageEvent(messageIds[1], 'delivered'), { at: Math.floor(h.clock.time / 1000) - 301 });
    assert.equal(old.status, 401);
    assert.equal((await h.store.getText(textIds[1]))?.status, 'accepted');
    const edge = await h.webhook(messageEvent(messageIds[1], 'delivered'), { at: Math.floor(h.clock.time / 1000) - 300 });
    assert.equal(edge.status, 200);
  });

  test('without WEBHOOK_SECRET nothing is accepted, even a request signed with an empty key', async () => {
    const h = await webHarness({ WEBHOOK_SECRET: '' });
    const response = await h.webhook(messageEvent('msg_x', 'delivered'), { secret: '' });
    assert.equal(response.status, 503);
    assert.equal((await body(response)).code, 'webhook_not_configured');
  });

  test('a delivered event updates the text, with the reason and the price when present', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    assert.equal((await h.webhook(messageEvent(messageIds[0], 'delivered', { price: 0.0075 }))).status, 200);
    const code = await h.store.getText(textIds[0]);
    assert.equal(code?.status, 'delivered');
    assert.equal(code?.price, 0.0075);
    assert.equal((await h.webhook(messageEvent(messageIds[1], 'failed', { reason: 'The carrier rejected the message' }))).status, 200);
    const link = await h.store.getText(textIds[1]);
    assert.equal(link?.status, 'failed');
    assert.equal(link?.reason, 'The carrier rejected the message');
  });

  test('a failure reason from a webhook is formatted with its code, the same as a polled status', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    await h.webhook(messageEvent(messageIds[1], 'failed', { reason: 'The number cannot receive texts', reason_code: 'DELIVERY_003' }));
    assert.equal((await h.store.getText(textIds[1]))?.reason, 'DELIVERY_003: The number cannot receive texts');
    await h.webhook(messageEvent(messageIds[0], 'failed', { reason: 'Rejected by the carrier' }));
    assert.equal((await h.store.getText(textIds[0]))?.reason, 'Rejected by the carrier');
  });

  test('the status comes from the event name when the payload has none', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    await h.webhook({ field: 'message', event: 'message.sent', payload: { message_id: messageIds[0] } });
    assert.equal((await h.store.getText(textIds[0]))?.status, 'sent');
  });

  test('a failed status write releases the event id so the delivery can be retried', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    const record = h.store.recordTextStatus.bind(h.store);
    let writes = 0;
    h.store.recordTextStatus = async (...args) => {
      if (writes++ === 0) throw new Error('connection terminated');
      return record(...args);
    };
    const event = messageEvent(messageIds[1], 'delivered');
    assert.equal((await h.webhook(event, { id: 'evt_retry' })).status, 500);
    assert.equal((await h.store.getText(textIds[1]))?.status, 'accepted');
    const retry = await h.webhook(event, { id: 'evt_retry' });
    assert.equal(retry.status, 200);
    assert.deepEqual(await body(retry), { received: true });
    assert.equal((await h.store.getText(textIds[1]))?.status, 'delivered');
    assert.deepEqual(await body(await h.webhook(event, { id: 'evt_retry' })), { received: true, duplicate: true });
    assert.equal(writes, 2);
  });

  test('a replayed event id changes nothing and is answered 200', async () => {
    const h = await webHarness();
    const { messageIds } = await recordCall(h);
    let writes = 0;
    const record = h.store.recordTextStatus.bind(h.store);
    h.store.recordTextStatus = async (...args) => {
      writes++;
      return record(...args);
    };
    const first = await h.webhook(messageEvent(messageIds[0], 'delivered'), { id: 'msg_evt_1' });
    assert.deepEqual(await body(first), { received: true });
    const again = await h.webhook(messageEvent(messageIds[0], 'delivered'), { id: 'msg_evt_1' });
    assert.equal(again.status, 200);
    assert.deepEqual(await body(again), { received: true, duplicate: true });
    assert.equal(writes, 1);
  });

  test('a late event never moves a text back, and an unknown message id is ignored', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    await h.webhook(messageEvent(messageIds[1], 'delivered'));
    await h.webhook(messageEvent(messageIds[1], 'sent'));
    assert.equal((await h.store.getText(textIds[1]))?.status, 'delivered');
    assert.equal((await h.webhook(messageEvent('msg_unknown', 'delivered'))).status, 200);
  });

  test('other events are acknowledged and change nothing, and an inbound message is not a status', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    assert.equal((await h.webhook({ field: 'call', event: 'call.completed', payload: { call_id: 'x' } })).status, 200);
    assert.equal((await h.webhook({ field: 'message', event: 'message.received', payload: { message_id: messageIds[0], message_status: 'DELIVERED' } })).status, 200);
    assert.equal((await h.store.getText(textIds[0]))?.status, 'accepted');
  });

  test('a signed body that is not JSON is a 400 and does not use up the event id', async () => {
    const h = await webHarness();
    const { textIds, messageIds } = await recordCall(h);
    const bad = await h.webhook({}, { raw: 'not json', id: 'msg_evt_9' });
    assert.equal(bad.status, 400);
    const good = await h.webhook(messageEvent(messageIds[0], 'delivered'), { id: 'msg_evt_9' });
    assert.deepEqual(await body(good), { received: true });
    assert.equal((await h.store.getText(textIds[0]))?.status, 'delivered');
  });

  test('the older x-webhook header set works too and deduplicates on the event id header', async () => {
    const h = await webHarness();
    const { messageIds, textIds } = await recordCall(h);
    const raw = JSON.stringify(messageEvent(messageIds[0], 'delivered'));
    const at = Math.floor(h.clock.time / 1000);
    const send = (eventId: string) =>
      h.api.handle(
        new Request(`${ORIGIN}/webhooks/sent`, {
          method: 'POST',
          headers: { 'x-webhook-id': 'sub_1', 'x-webhook-event-id': eventId, 'x-webhook-timestamp': String(at), 'x-webhook-signature': signBody(WEBHOOK_SECRET, 'sub_1', at, raw) },
          body: raw,
        }),
        {},
      );
    assert.deepEqual(await body(await send('evt_1')), { received: true });
    assert.deepEqual(await body(await send('evt_1')), { received: true, duplicate: true });
    assert.equal((await h.store.getText(textIds[0]))?.status, 'delivered');
  });
});

describe('the dashboard data', () => {
  test('the summary counts what the store holds', async () => {
    const h = await webHarness();
    const { messageIds } = await recordCall(h);
    await h.webhook(messageEvent(messageIds[0], 'delivered'));
    await h.webhook(messageEvent(messageIds[1], 'delivered'));
    const cookie = await h.signIn();
    const summary = await body(await h.call('/api/admin/summary', { cookie }));
    assert.equal(summary.callsToday, 1);
    assert.equal(summary.textsDelivered, 2);
    assert.equal(summary.transferred, 0);
    assert.equal(summary.flagged, 0);
    assert.equal(summary.activeCalls, 0);
  });

  test('the call list and the detail hold the timeline and the texts, with masked numbers only', async () => {
    const h = await webHarness();
    const { callId, messageIds } = await recordCall(h);
    await h.webhook(messageEvent(messageIds[0], 'delivered'));
    const cookie = await h.signIn();
    const listText = await (await h.call('/api/admin/calls', { cookie })).text();
    const list = JSON.parse(listText) as Record<string, unknown>[];
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, callId);
    assert.equal(list[0]?.caller, '+1415***0111');
    assert.equal(list[0]?.verified, true);
    assert.equal(list[0]?.durationSeconds, 60);
    assert.equal(list[0]?.live, false);

    const detailText = await (await h.call(`/api/admin/calls/${callId}`, { cookie })).text();
    const detail = JSON.parse(detailText) as { events: { kind: string }[]; texts: { kind: string; to: string; status: string; canRefresh: boolean; linkKind: string | null }[] };
    assert.deepEqual(detail.events.map((event) => event.kind), ['call_started', 'identified']);
    assert.deepEqual(detail.texts.map((text) => [text.kind, text.status, text.to, text.canRefresh]), [
      ['code', 'delivered', '+1415***0111', true],
      ['link', 'accepted', '+1415***0111', true],
    ]);
    assert.equal(detail.texts[1]?.linkKind, 'bill');
    for (const text of [listText, detailText]) {
      assert.doesNotMatch(text, /\+14155550111|4155550111/, 'no full number');
      assert.ok(!text.includes(ELENA.accountNumber), 'no account number');
      assert.ok(!text.includes('msg_code_1'), 'no Sent message id');
    }
  });

  test('a live call shows as live, and the list can be paged', async () => {
    const h = await webHarness();
    for (let n = 1; n <= 3; n++) await h.store.startCall({ id: `call_${n}`, sessionId: `s${n}`, callerMasked: null }, h.clock.now() + n);
    const cookie = await h.signIn();
    const list = (await (await h.call('/api/admin/calls?limit=2', { cookie })).json()) as { id: string; live: boolean; caller: string | null }[];
    assert.deepEqual(list.map((call) => call.id), ['call_3', 'call_2']);
    assert.equal(list[0]?.live, true);
    assert.equal(list[0]?.caller, null);
    const next = (await (await h.call('/api/admin/calls?limit=2&offset=2', { cookie })).json()) as { id: string }[];
    assert.deepEqual(next.map((call) => call.id), ['call_1']);
    const wild = await h.call('/api/admin/calls?limit=-5&offset=abc', { cookie });
    assert.equal(wild.status, 200);
  });

  test('an unknown call is a 404', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    assert.equal((await h.call('/api/admin/calls/call_missing', { cookie })).status, 404);
    assert.equal((await h.call('/api/admin/calls/%E0%A4%A', { cookie })).status, 404);
  });
});

describe('refreshing the status of a text', () => {
  test('reads the status from Sent and records it', async () => {
    const h = await webHarness();
    const { textIds } = await recordCall(h);
    const cookie = await h.signIn();
    const response = await h.call(`/api/admin/texts/${textIds[1]}/refresh`, { method: 'POST', cookie });
    assert.equal(response.status, 200);
    const data = await body(response);
    assert.equal(data.status, 'delivered');
    assert.equal((await h.store.getText(textIds[1]))?.status, 'delivered');
    assert.equal((await h.store.getText(textIds[0]))?.status, 'accepted', 'the other text is untouched');
  });

  test('an unknown text is 404 and a text that Sent never named is 409', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    assert.equal((await h.call('/api/admin/texts/999/refresh', { method: 'POST', cookie })).status, 404);
    await h.store.startCall({ id: 'call_nomsg', sessionId: 's', callerMasked: null }, h.clock.now());
    const text = await h.store.beginText({ callId: 'call_nomsg', kind: 'code', linkKind: null, toMasked: '+1415***0111', template: 'verification_code', idempotencyKey: 'k1' }, h.clock.now());
    const response = await h.call(`/api/admin/texts/${text.id}/refresh`, { method: 'POST', cookie });
    assert.equal(response.status, 409);
    assert.equal((await body(response)).code, 'no_message_id');
  });

  test('a failure of Sent is reported with its own words and the right status, and no text is sent', async () => {
    const h = await webHarness();
    const { textIds } = await recordCall(h);
    const cookie = await h.signIn();
    h.messenger.textStatus = async () => {
      throw new MessengerError('unavailable', 'Sent did not answer in time.');
    };
    const response = await h.call(`/api/admin/texts/${textIds[1]}/refresh`, { method: 'POST', cookie });
    assert.equal(response.status, 503);
    assert.deepEqual(await body(response), { error: 'Sent did not answer in time.', code: 'sent_unavailable' });
    h.messenger.textStatus = async () => {
      throw new MessengerError('auth', 'Sent refused the API key.');
    };
    assert.equal((await h.call(`/api/admin/texts/${textIds[1]}/refresh`, { method: 'POST', cookie })).status, 502, 'a bad key at Sent is not a 401, which would send the admin to the login page');
    assert.equal(h.messenger.sent.length, 0);
  });

  test('no route sends a text', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    for (const path of ['/api/admin/texts', '/api/admin/texts/send', '/api/admin/send', '/api/admin/calls/call_dash_1/texts']) {
      const response = await h.call(path, { method: 'POST', cookie, body: { to: '+14155550166', kind: 'code' } });
      assert.ok([404, 405].includes(response.status), path);
    }
    assert.equal(h.messenger.sent.length, 0);
  });
});

describe('readiness', () => {
  const checkMap = async (h: WebHarness, query = '') => {
    const cookie = await h.signIn();
    const data = (await (await h.call(`/api/admin/readiness${query}`, { cookie })).json()) as { status: string; checks: { id: string; status: string; detail: string; fix: string | null }[] };
    return { status: data.status, byId: new Map(data.checks.map((check) => [check.id, check])) };
  };

  test('a complete setup has no failure, and the checks that pass have no fix', async () => {
    const h = await webHarness({ LINK_BASE_URL: 'https://help.brightline-fiber.io', WEBHOOK_SECRET });
    const { status, byId } = await checkMap(h);
    assert.equal(status, 'ok');
    assert.deepEqual([...byId.keys()], ['agent', 'template_code', 'template_link', 'number', 'llm', 'link_base', 'webhook', 'database', 'browser_call']);
    for (const check of byId.values()) {
      assert.equal(check.status, 'ok', check.id);
      assert.equal(check.fix, null, check.id);
    }
  });

  test('every problem has a hint that names the command or the setting to change', async () => {
    const h = await webHarness({ WEBHOOK_SECRET: '', SENT_SANDBOX: 'true' });
    h.sent.agent = undefined;
    h.sent.templates = [{ id: 't', name: 'account_link', status: 'REJECTED', createdAt: 0 }];
    h.sent.numbers = [];
    const { status, byId } = await checkMap(h);
    assert.equal(status, 'fail');
    assert.match(byId.get('agent')?.fix ?? '', /npm run setup:agent/);
    assert.equal(byId.get('template_code')?.status, 'fail');
    assert.match(byId.get('template_code')?.fix ?? '', /npm run setup:templates/);
    assert.equal(byId.get('template_link')?.status, 'fail');
    assert.match(byId.get('template_link')?.detail ?? '', /rejected/);
    assert.match(byId.get('number')?.fix ?? '', /npm run setup:number/);
    assert.equal(byId.get('webhook')?.status, 'ok', 'a webhook is optional, because the status is also read from Sent');
    assert.equal(byId.get('webhook')?.fix, null);
    assert.equal(byId.get('browser_call')?.status, 'ok');
    assert.match(byId.get('browser_call')?.detail ?? '', /account number and the mobile number on the account, then reads the code/);
    assert.match(byId.get('sandbox')?.fix ?? '', /SENT_SANDBOX/);
    assert.match(byId.get('link_base')?.fix ?? '', /LINK_BASE_URL/, 'the default link address is an example address');
  });

  test('the webhook check says what happens without a secret, and is not a warning', async () => {
    const without = (await checkMap(await webHarness({ WEBHOOK_SECRET: '' }))).byId.get('webhook');
    assert.equal(without?.status, 'ok');
    assert.equal(without?.detail, 'Delivery status is read from Sent every few seconds. A webhook is optional and gives faster updates; run npm run setup:webhook to add one.');
    const withSecret = (await checkMap(await webHarness({ WEBHOOK_SECRET }))).byId.get('webhook');
    assert.equal(withSecret?.status, 'ok');
    assert.match(withSecret?.detail ?? '', /WEBHOOK_SECRET is set/);
  });

  test('the link address is ok when public, a warning that names PUBLIC_BASE_URL when it is on this computer, and a warning when it is an example', async () => {
    const real = (await checkMap(await webHarness({ LINK_BASE_URL: 'https://help.brightline-fiber.io' }))).byId.get('link_base');
    assert.equal(real?.status, 'ok');
    assert.equal(real?.fix, null);
    for (const loopback of ['http://localhost:8080/help', 'http://127.0.0.1:8080/help', 'http://brightline.local/help']) {
      const check = (await checkMap(await webHarness({ LINK_BASE_URL: loopback }))).byId.get('link_base');
      assert.equal(check?.status, 'warn', loopback);
      assert.equal(check?.detail, 'Links open only on this computer. Set PUBLIC_BASE_URL to a public address, for example a tunnel, so a phone can open them.', loopback);
      assert.match(check?.fix ?? '', /PUBLIC_BASE_URL/);
    }
    for (const example of ['https://help.brightline-fiber.example', 'https://help.example.com', 'https://brightline.test']) {
      const check = (await checkMap(await webHarness({ LINK_BASE_URL: example }))).byId.get('link_base');
      assert.equal(check?.status, 'warn', example);
      assert.match(check?.detail ?? '', /example address/);
      assert.match(check?.fix ?? '', /LINK_BASE_URL/);
    }
    const plain = (await checkMap(await webHarness({ LINK_BASE_URL: 'http://help.brightline-fiber.io' }))).byId.get('link_base');
    assert.equal(plain?.status, 'warn');
    assert.match(plain?.fix ?? '', /https/);
  });

  test('a template that is still in review is a warning and an agent that cannot transfer is a warning', async () => {
    const h = await webHarness();
    h.sent.templates = [
      { id: 'a', name: 'verification_code', status: 'PENDING', createdAt: 0 },
      { id: 'b', name: 'account_link', status: 'APPROVED', createdAt: 0 },
    ];
    if (h.sent.agent) h.sent.agent = { ...h.sent.agent, transferTargets: [] };
    const { byId } = await checkMap(h);
    assert.equal(byId.get('template_code')?.status, 'warn');
    assert.equal(byId.get('agent')?.status, 'warn');
    assert.ok(!byId.get('agent')?.detail.includes('4155550177'), 'the support number is masked');
  });

  test('an agent that is not a text session agent fails', async () => {
    const h = await webHarness();
    if (h.sent.agent) h.sent.agent = { ...h.sent.agent, sessionType: 'audio' };
    const { byId } = await checkMap(h);
    assert.equal(byId.get('agent')?.status, 'fail');
  });

  test('a number that is bound to a different agent does not count', async () => {
    const h = await webHarness();
    h.sent.numbers = [{ number: VOICE_NUMBER, status: 'ACTIVE', agentId: 'agent_other', routesTo: 'agent', callbackUrl: null }];
    assert.equal((await checkMap(h)).byId.get('number')?.status, 'fail');
  });

  test('without a Sent API key Sent is not asked, and the checks say they were skipped', async () => {
    const h = await webHarness();
    const api = createApi({ services: { ...h.services, config: { ...h.config, sentApiKey: '' } }, sent: h.sent });
    const cookie = await h.signIn();
    const response = await api.handle(new Request(`${ORIGIN}/api/admin/readiness`, { headers: { host: 'localhost:8080', cookie } }), {});
    const data = (await response.json()) as { checks: { id: string; status: string; fix: string | null }[] };
    assert.equal(h.sent.calls, 0);
    assert.deepEqual(data.checks.filter((check) => check.status === 'skipped').map((check) => check.id), ['agent', 'template_code', 'template_link', 'number']);
    assert.ok(data.checks.filter((check) => check.status === 'skipped').every((check) => /SENT_DM_API_KEY/.test(check.fix ?? '')));
  });

  test('when Sent cannot be reached the checks fail with a hint and the route still answers 200', async () => {
    const h = await webHarness();
    h.sent.failWith = new MessengerError('unavailable', 'Sent did not answer in time.');
    const cookie = await h.signIn();
    const response = await h.call('/api/admin/readiness', { cookie });
    assert.equal(response.status, 200);
    const data = (await response.json()) as { status: string; checks: { id: string; status: string; detail: string; fix: string | null }[] };
    assert.equal(data.status, 'fail');
    const number = data.checks.find((check) => check.id === 'number');
    assert.equal(number?.detail, 'Sent did not answer in time.');
    assert.match(number?.fix ?? '', /SENT_DM_API_KEY/);
    assert.ok(!JSON.stringify(data).includes('sk_test_fake_key'), 'the key never appears');
  });

  test('the report is kept for thirty seconds and ?refresh=1 asks again', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    await h.call('/api/admin/readiness', { cookie });
    const first = h.sent.calls;
    assert.ok(first > 0);
    await h.call('/api/admin/readiness', { cookie });
    assert.equal(h.sent.calls, first);
    await h.call('/api/admin/readiness?refresh=1', { cookie });
    assert.equal(h.sent.calls, first * 2);
    h.clock.advance(31_000);
    await h.call('/api/admin/readiness', { cookie });
    assert.equal(h.sent.calls, first * 3);
  });
});

describe('the browser call', () => {
  test('reports the voice number that is bound to the agent', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    const data = await body(await h.call('/api/admin/web-call', { cookie }));
    assert.deepEqual(data, { available: true, number: VOICE_NUMBER, code: null, reason: null });
  });

  test('needs only a bound voice number: no demo account is involved', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    const data = await body(await h.call('/api/admin/web-call', { cookie }));
    assert.equal(data.available, true);
    assert.doesNotMatch(JSON.stringify(data), /BROWSER_CALL_CUSTOMER|demo/i);
  });

  test('says why it is not available: no bound number, a callback URL, no Sent key, or Sent not reachable', async () => {
    const noKey = await webHarness();
    const noKeyApi = createApi({ services: { ...noKey.services, config: { ...noKey.config, sentApiKey: '' } }, sent: noKey.sent });
    const noKeyCookie = await noKey.signIn();
    const missing = (await (await noKeyApi.handle(new Request(`${ORIGIN}/api/admin/web-call`, { headers: { host: 'localhost:8080', cookie: noKeyCookie } }), {})).json()) as { available: boolean; code: string };
    assert.equal(missing.available, false);
    assert.equal(missing.code, 'no_sent');
    assert.equal(noKey.sent.calls, 0);

    const unbound = await webHarness();
    unbound.sent.numbers = [];
    const unboundCookie = await unbound.signIn();
    assert.equal((await body(await unbound.call('/api/admin/web-call', { cookie: unboundCookie }))).code, 'no_number');

    const callback = await webHarness();
    callback.sent.numbers = [{ number: VOICE_NUMBER, status: 'ACTIVE', agentId: callback.config.voiceAgentId, routesTo: 'agent', callbackUrl: 'https://example.com/voice' }];
    const callbackCookie = await callback.signIn();
    const blocked = await body(await callback.call('/api/admin/web-call', { cookie: callbackCookie }));
    assert.equal(blocked.code, 'callback_url');
    assert.equal(blocked.available, false);
    assert.ok(!String(blocked.reason).includes('4155550199'), 'the number is masked in the reason');

    const down = await webHarness();
    down.sent.failWith = new MessengerError('unavailable', 'Sent did not answer in time.');
    const downCookie = await down.signIn();
    assert.equal((await body(await down.call('/api/admin/web-call', { cookie: downCookie }))).code, 'sent_unreachable');
  });

  test('prefers a bound number with no callback URL', async () => {
    const h = await webHarness();
    h.sent.numbers = [
      { number: '+14155550188', status: 'ACTIVE', agentId: h.config.voiceAgentId, routesTo: 'agent', callbackUrl: 'https://example.com/voice' },
      { number: VOICE_NUMBER, status: 'ACTIVE', agentId: h.config.voiceAgentId, routesTo: 'agent', callbackUrl: null },
    ];
    const cookie = await h.signIn();
    assert.equal((await body(await h.call('/api/admin/web-call', { cookie }))).number, VOICE_NUMBER);
  });

  test('the token route answers plain text, with a fresh identity and the bound number', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    const first = await h.call('/api/admin/web-call/token', { method: 'POST', cookie });
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type') ?? '', /^text\/plain/);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.equal(await first.text(), 'vt_test_1');
    await h.call('/api/admin/web-call/token', { method: 'POST', cookie });
    assert.equal(h.sent.minted.length, 2);
    assert.match(h.sent.minted[0]?.identity ?? '', /^browser-[0-9a-f]{16}$/);
    assert.notEqual(h.sent.minted[0]?.identity, h.sent.minted[1]?.identity);
    assert.equal(h.sent.minted[0]?.number, VOICE_NUMBER);
    assert.equal(h.sent.minted[0]?.ttlSeconds, 900);
  });

  test('no token is minted when the page cannot place a call', async () => {
    const h = await webHarness();
    h.sent.numbers = [];
    const cookie = await h.signIn();
    const response = await h.call('/api/admin/web-call/token', { method: 'POST', cookie });
    assert.equal(response.status, 409);
    assert.equal((await body(response)).code, 'no_number');
    assert.equal(h.sent.minted.length, 0);
  });

  test('ten tokens a minute per address, then 429 with Retry-After, and the next minute is free', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    for (let n = 0; n < 10; n++) assert.equal((await h.call('/api/admin/web-call/token', { method: 'POST', cookie })).status, 200);
    const limited = await h.call('/api/admin/web-call/token', { method: 'POST', cookie });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(h.sent.minted.length, 10);
    h.clock.advance(61_000);
    assert.equal((await h.call('/api/admin/web-call/token', { method: 'POST', cookie })).status, 200);
  });

  test('a failure of Sent when minting is a JSON error and never leaks a token', async () => {
    const h = await webHarness();
    const cookie = await h.signIn();
    h.sent.mintVoiceToken = async () => {
      throw new MessengerError('rejected', 'Sent refused the request.');
    };
    const response = await h.call('/api/admin/web-call/token', { method: 'POST', cookie });
    assert.equal(response.status, 502);
    assert.deepEqual(await body(response), { error: 'Sent refused the request.', code: 'sent_rejected' });
  });
});

describe('a dashboard without a password', () => {
  const OPEN = { ADMIN_PASSWORD: '' };

  test('answers on a loopback name and refuses any other Host, so a page that rebinds its own name cannot read it', async () => {
    const h = await webHarness(OPEN);
    await recordCall(h);
    for (const host of ['localhost:8080', '127.0.0.1:8080', '[::1]:8080']) {
      assert.equal((await h.call('/api/admin/summary', { headers: { host } })).status, 200, host);
    }
    for (const host of ['evil.example', 'evil.example:8080', '127.0.0.1.evil.example', '192.0.2.5:8080']) {
      const response = await h.call('/api/admin/summary', { headers: { host } });
      const text = await response.text();
      assert.equal(response.status, 403, host);
      assert.equal((JSON.parse(text) as { code: string }).code, 'bad_host', host);
      assert.doesNotMatch(text, /callsToday/, host);
    }
  });

  test('the token route and the other routes are refused for a rebound Host too, even with a matching Origin', async () => {
    const h = await webHarness(OPEN);
    const evil = { host: 'evil.example' };
    const token = await h.call('/api/admin/web-call/token', { method: 'POST', headers: evil, origin: 'http://evil.example' });
    assert.equal(token.status, 403);
    assert.equal(h.sent.minted.length, 0);
    assert.equal((await h.call('/api/session', { headers: evil })).status, 403);
    assert.equal((await h.call('/api/admin/calls', { headers: evil })).status, 403);
    assert.equal(h.sent.calls, 0, 'Sent was not asked');
  });

  test('the health check and the signed webhook do not depend on the Host', async () => {
    const h = await webHarness(OPEN);
    assert.equal((await h.call('/healthz', { headers: { host: 'internal-lb.example' } })).status, 200);
    assert.equal((await h.webhook(messageEvent('msg_x', 'delivered'))).status, 200);
  });

  test('behind a trusted proxy the forwarded host is the one checked, and it is ignored without one', async () => {
    const proxied = await webHarness({ ...OPEN, TRUST_PROXY: '1' });
    assert.equal((await proxied.call('/api/admin/summary', { headers: { 'x-forwarded-host': 'evil.example' } })).status, 403);
    assert.equal((await proxied.call('/api/admin/summary', { headers: { 'x-forwarded-host': 'localhost:3000' } })).status, 200);
    const direct = await webHarness(OPEN);
    assert.equal((await direct.call('/api/admin/summary', { headers: { 'x-forwarded-host': 'evil.example' } })).status, 200);
  });

  test('with a password set the Host does not matter, because the cookie decides', async () => {
    const h = await webHarness();
    const response = await h.call('/api/admin/summary', { headers: { host: 'evil.example' } });
    assert.equal(response.status, 401);
    assert.equal((await body(response)).code, 'unauthorized');
    const login = await h.call('/api/login', { method: 'POST', headers: { host: 'evil.example' }, origin: 'http://evil.example', body: { password: 'wrong' } });
    assert.equal(login.status, 401);
  });
});

describe('logging out ends the session on the server', () => {
  test('a copy of the cookie stops working after logout, and a second sign in is not affected', async () => {
    const h = await webHarness();
    const mine = await h.signIn();
    const other = await h.signIn();
    assert.equal((await h.call('/api/admin/summary', { cookie: mine })).status, 200);
    const out = await h.call('/api/logout', { method: 'POST', cookie: mine });
    assert.equal(out.status, 200);
    assert.equal((await h.call('/api/admin/summary', { cookie: mine })).status, 401, 'the stolen copy is refused');
    assert.equal((await body(await h.call('/api/session', { cookie: mine }))).signedIn, false);
    assert.equal((await h.call('/api/admin/summary', { cookie: other })).status, 200);
  });

  test('a logout from another site cannot revoke a session, and a forged cookie revokes nothing', async () => {
    const h = await webHarness();
    const mine = await h.signIn();
    assert.equal((await h.call('/api/logout', { method: 'POST', cookie: mine, origin: 'https://evil.example' })).status, 403);
    await h.call('/api/logout', { method: 'POST', cookie: 'mcm_admin_session=9999999999.000000000000000000000000.forged' });
    assert.equal((await h.call('/api/admin/summary', { cookie: mine })).status, 200);
  });
});

describe('the proxy setting', () => {
  test('a TRUST_PROXY value that is not true, false or a number stops the app at startup', async () => {
    const h = await webHarness();
    assert.throws(() => createApi({ services: { ...h.services, config: { ...h.config, trustProxy: 'loopback' } } }), /TRUST_PROXY must be true, false or a whole number/);
    assert.doesNotThrow(() => createApi({ services: { ...h.services, config: { ...h.config, trustProxy: 2 } } }));
  });
});

describe('the bill page', () => {
  const token = (h: WebHarness, customerId: string = ELENA.id) => createBillToken(customerId, h.config.linkSecret, h.clock.now(), 30 * 60_000);
  const open = (h: WebHarness, t: string, init: Parameters<WebHarness['call']>[1] = {}) => h.call(`/help/billing?t=${encodeURIComponent(t)}`, init);

  test('shows the bill of the customer in the token: the holder, the plan, the amount due, the dates and the note about the time', async () => {
    const h = await webHarness();
    const response = await open(h, token(h));
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Elena B\./);
    assert.match(html, /Fiber 500/);
    assert.match(html, /Account ending in 1735/);
    assert.match(html, /<strong>\$84\.20<\/strong>/, 'the amount due is the balance in the store');
    assert.match(html, /\$64\.99/);
    assert.match(html, /2026-12-01/);
    assert.match(html, /2026-12-15/);
    assert.match(html, /This link was texted to the number on file and works for 30 minutes\./);
    assert.match(html, /Sample bill from the mid-call-messaging repo\. Replace LINK_BASE_URL with your own site\./);
    assert.match(html, /disabled>Pay now \(sample, does nothing\)/);
  });

  test('the number of minutes in the note is the setting of the app', async () => {
    const h = await webHarness({ LINK_TTL_MINUTES: '60' });
    assert.match(await (await open(h, token(h))).text(), /works for 60 minutes\./);
  });

  test('the page holds no phone number, no full account number, no token and no run of eight digits, and the response says the same for the alias', async () => {
    const h = await webHarness();
    const t = token(h);
    for (const path of ['/help/billing', '/help/bill']) {
      const html = await (await h.call(`${path}?t=${encodeURIComponent(t)}`)).text();
      assert.ok(!html.includes(ELENA.phone) && !html.includes(ELENA.phone.slice(2)) && !html.includes(ELENA.accountNumber), path);
      assert.ok(!html.includes(t) && !html.includes(t.split('.')[3] ?? 'x'), path);
      assert.doesNotMatch(html, /\d{8,}/, path);
      assert.doesNotMatch(html, /<form|<input|<script|\son[a-z]+=|href="http/i, path);
    }
  });

  test('is public: it needs no sign in and no cookie, and answers on any host name even when the dashboard has no password', async () => {
    const protectedApp = await webHarness();
    assert.equal((await open(protectedApp, token(protectedApp))).status, 200);
    const openApp = await webHarness({ ADMIN_PASSWORD: '' });
    const t = token(openApp);
    assert.equal((await open(openApp, t, { headers: { host: 'my-tunnel.example' } })).status, 200);
    assert.equal((await openApp.call('/api/admin/summary', { headers: { host: 'my-tunnel.example' } })).status, 403, 'the dashboard itself still refuses it');
  });

  test('a link of a customer who is no longer active gives the plain 410, and one of an active customer still works', async () => {
    const h = await webHarness();
    const elena = token(h);
    const tom = token(h, TOM.id);
    await h.store.replaceCustomers([TOM]);
    const gone = await open(h, elena);
    assert.equal(gone.status, 410);
    assert.match(await gone.text(), /This link has expired or is not valid\. Call the help desk again and ask for a new one\./);
    assert.equal((await open(h, tom)).status, 200);
  });

  test('every value in the page is escaped, so a name or a plan cannot add markup', async () => {
    const h = await webHarness();
    await h.store.upsertCustomer({ ...ELENA, name: '<script>alert(1)</script> Smith', plan: '"><img src=x onerror=alert(1)>' });
    const html = await (await open(h, token(h))).text();
    assert.doesNotMatch(html, /<script|<img/i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;|&lt;script/);
    assert.match(html, /&quot;&gt;&lt;img/);
  });

  test('an expired link, an altered link and a missing link all give the same page and the same status', async () => {
    const h = await webHarness();
    const good = token(h);
    const pages = new Set<string>();
    for (const t of ['', 'nonsense', `${good}x`, good.replace(/\.[^.]*$/, '.AAAA')]) {
      const response = await open(h, t);
      assert.equal(response.status, 410, t);
      pages.add(await response.text());
    }
    h.clock.advance(31 * 60_000);
    const late = await open(h, good);
    assert.equal(late.status, 410);
    pages.add(await late.text());
    assert.equal(pages.size, 1);
  });

  test('takes GET only and sets the headers that keep it private', async () => {
    const h = await webHarness();
    const post = await h.call(`/help/billing?t=${encodeURIComponent(token(h))}`, { method: 'POST', body: {} });
    assert.equal(post.status, 405);
    const response = await open(h, token(h));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    assert.match(response.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);
  });
});

describe('readiness when Sent connects in', () => {
  const SIGNING = `whsec_${Buffer.from('readiness-signing-secret-0123456789').toString('base64')}`;
  const serve = async (extra: Record<string, string> = {}) => webHarness({ WEBHOOK_SECRET: '', VOICE_MODE: 'serve', SENT_VOICE_SIGNING_SECRET: SIGNING, PUBLIC_BASE_URL: 'https://calls.example.org', ...extra });
  const checks = async (h: WebHarness) => {
    const cookie = await h.signIn();
    const data = (await (await h.call('/api/admin/readiness', { cookie })).json()) as { checks: { id: string; status: string; detail: string; fix: string | null }[] };
    return new Map(data.checks.map((check) => [check.id, check]));
  };

  test('says that Sent connects in to the address of this deployment, that the signing secret is set, and which database is used', async () => {
    const h = await serve({ DATABASE_URL: 'postgresql://app:secret-pass@db.example.org:5432/app' });
    if (h.sent.agent) h.sent.agent = { ...h.sent.agent, websocketUrl: 'wss://calls.example.org/voice/ws' };
    const byId = await checks(h);
    assert.equal(byId.get('voice_connection')?.status, 'ok');
    assert.match(byId.get('voice_connection')?.detail ?? '', /connects in to calls\.example\.org at \/voice\/ws, which is this app/);
    assert.equal(byId.get('signing_secret')?.status, 'ok');
    assert.match(byId.get('signing_secret')?.detail ?? '', /SENT_VOICE_SIGNING_SECRET is set/);
    assert.equal(byId.get('database')?.status, 'ok');
    assert.match(byId.get('database')?.detail ?? '', /Postgres/);
    assert.equal(byId.get('webhook')?.status, 'ok');
    assert.match(byId.get('webhook')?.detail ?? '', /read from Sent when the dashboard is opened and after each call\. A webhook is optional/);
    const text = JSON.stringify([...byId.values()]);
    assert.ok(!text.includes('secret-pass') && !text.includes('db.example.org') && !text.includes(SIGNING), 'no address, password or secret in the report');
  });

  test('warns when the agent has no websocket address, or one that points somewhere else, and gives the command', async () => {
    const none = await serve();
    const missing = (await checks(none)).get('voice_connection');
    assert.equal(missing?.status, 'fail');
    assert.match(missing?.detail ?? '', /no websocket address/);
    assert.match(missing?.fix ?? '', /agent update --websocket-url wss:\/\/calls\.example\.org\/voice\/ws/);
    const other = await serve();
    if (other.sent.agent) other.sent.agent = { ...other.sent.agent, websocketUrl: 'wss://old-host.example.net/voice/ws' };
    const moved = (await checks(other)).get('voice_connection');
    assert.equal(moved?.status, 'warn');
    assert.match(moved?.detail ?? '', /old-host\.example\.net/);
    assert.match(moved?.fix ?? '', /calls\.example\.org\/voice\/ws/);
  });

  test('warns that SQLite is lost on a host with no persistent disk, and says nothing about a connection in connect mode', async () => {
    const byId = await checks(await serve());
    assert.equal(byId.get('database')?.status, 'warn');
    assert.match(byId.get('database')?.fix ?? '', /DATABASE_URL/);
    const connect = await checks(await webHarness({ WEBHOOK_SECRET: '' }));
    assert.equal(connect.get('voice_connection'), undefined);
    assert.equal(connect.get('signing_secret'), undefined);
    assert.equal(connect.get('database')?.status, 'ok');
    assert.match(connect.get('database')?.detail ?? '', /SQLite file on this machine/);
    assert.match(connect.get('webhook')?.detail ?? '', /read from Sent every few seconds/);
  });

  test('is skipped without a Sent API key, and Sent is not asked', async () => {
    const h = await serve();
    const api = createApi({ services: { ...h.services, config: { ...h.config, sentApiKey: '' } }, sent: h.sent });
    const cookie = await h.signIn();
    const data = (await (await api.handle(new Request(`${ORIGIN}/api/admin/readiness`, { headers: { host: 'localhost:8080', cookie } }), {})).json()) as { checks: { id: string; status: string }[] };
    assert.equal(h.sent.calls, 0);
    assert.deepEqual(data.checks.filter((check) => check.status === 'skipped').map((check) => check.id), ['agent', 'voice_connection', 'template_code', 'template_link', 'number']);
  });
});
