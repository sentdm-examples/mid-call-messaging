import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { signBody } from '../scripts/sign';
import { readWebhookHeaders, REPLAY_WINDOW_SECONDS, verifyWebhook } from '../src/signature';

const KEY = Buffer.from('a-test-only-signing-key-0123456789');
const SECRET = `whsec_${KEY.toString('base64')}`;
const BODY = '{"field":"message","event":"message.delivered"}';
const TS = 1_800_000_000;

// An independent implementation of the documented scheme: HMAC-SHA256 over "id.timestamp.body" with the decoded key.
function expected(id: string, timestamp: string | number, body: string | Buffer, key: Buffer = KEY): string {
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')]);
  return `v1,${createHmac('sha256', key).update(signed).digest('base64')}`;
}

const check = (signature: string, options: { now?: number; id?: string; raw?: Buffer; secret?: string; timestamp?: string } = {}) =>
  verifyWebhook(options.raw ?? Buffer.from(BODY), { id: options.id ?? 'msg_1', timestamp: options.timestamp ?? String(TS), signature }, options.secret ?? SECRET, options.now ?? TS);

describe('verifyWebhook', () => {
  test('accepts a signature built independently from id.timestamp.body', () => {
    assert.equal(check(expected('msg_1', TS, BODY)), true);
  });

  test('the signing helper of the mock produces the same signature', () => {
    assert.equal(signBody(SECRET, 'msg_1', TS, BODY), expected('msg_1', TS, BODY));
  });

  test('rejects a signature without the v1 prefix', () => {
    assert.equal(check(expected('msg_1', TS, BODY).slice(3)), false);
  });

  test('rejects a signature over a different id, timestamp or body', () => {
    assert.equal(check(expected('msg_2', TS, BODY)), false);
    assert.equal(check(expected('msg_1', TS + 1, BODY)), false);
    assert.equal(check(expected('msg_1', TS, `${BODY} `)), false);
  });

  test('the key is the base64 decoded secret, not the secret text', () => {
    const wrong = `v1,${createHmac('sha256', SECRET).update(`msg_1.${TS}.${BODY}`).digest('base64')}`;
    assert.equal(check(wrong), false);
  });

  test('the whsec_ prefix is optional on the configured secret', () => {
    assert.equal(check(expected('msg_1', TS, BODY), { secret: KEY.toString('base64') }), true);
  });

  test('verifies raw bytes that are not valid UTF-8 as the same bytes', () => {
    const bytes = Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d]);
    assert.equal(check(expected('msg_1', TS, bytes), { raw: bytes }), true);
    assert.equal(check(expected('msg_1', TS, Buffer.from(bytes.toString('utf8'))), { raw: bytes }), false);
  });

  test('an empty secret never verifies, even for a signature made with an empty key', () => {
    assert.equal(check(expected('msg_1', TS, BODY, Buffer.alloc(0)), { secret: '' }), false);
  });

  test('accepts one good signature among several separated by spaces', () => {
    assert.equal(check(`v1,AAAA ${expected('msg_1', TS, BODY)} v1,BBBB`), true);
    assert.equal(check('v1,AAAA v1,BBBB'), false);
  });

  test('tolerates whitespace around the list of signatures', () => {
    assert.equal(check(`  ${expected('msg_1', TS, BODY)}  `), true);
  });

  test('the window accepts exactly 300 seconds in either direction and refuses one more', () => {
    const signature = expected('msg_1', TS, BODY);
    assert.equal(REPLAY_WINDOW_SECONDS, 300);
    assert.equal(check(signature, { now: TS + 300 }), true);
    assert.equal(check(signature, { now: TS + 301 }), false);
    assert.equal(check(signature, { now: TS - 300 }), true);
    assert.equal(check(signature, { now: TS - 301 }), false);
  });

  test('refuses timestamps that are not plain whole numbers', () => {
    for (const timestamp of ['1e9', '-5', `${TS}.5`, 'abc', '', ` ${TS}`]) {
      assert.equal(check(expected('msg_1', timestamp, BODY), { timestamp, now: TS }), false, `timestamp "${timestamp}"`);
    }
  });

  test('refuses an empty id or an empty signature', () => {
    assert.equal(check(expected('', TS, BODY), { id: '' }), false);
    assert.equal(check(''), false);
  });
});

describe('readWebhookHeaders', () => {
  test('reads the webhook headers, where the signed id is the event id', () => {
    const headers = new Headers({ 'webhook-id': 'msg_7', 'webhook-timestamp': '123', 'webhook-signature': 'v1,abc' });
    assert.deepEqual(readWebhookHeaders(headers), { id: 'msg_7', eventId: 'msg_7', timestamp: '123', signature: 'v1,abc' });
  });

  test('reads the older x-webhook headers, where the event id is a separate header', () => {
    const headers = new Headers({ 'x-webhook-id': 'sub_1', 'x-webhook-event-id': 'evt_9', 'x-webhook-timestamp': '123', 'x-webhook-signature': 'v1,abc' });
    assert.deepEqual(readWebhookHeaders(headers), { id: 'sub_1', eventId: 'evt_9', timestamp: '123', signature: 'v1,abc' });
  });

  test('never mixes the two sets: a request with webhook-id ignores the x-webhook headers', () => {
    const headers = new Headers({ 'webhook-id': 'msg_7', 'x-webhook-timestamp': '999', 'x-webhook-signature': 'v1,forged' });
    const read = readWebhookHeaders(headers);
    assert.equal(read.timestamp, '');
    assert.equal(read.signature, '');
  });
});
