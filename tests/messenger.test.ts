import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ManualClock, type MockSent } from '../scripts/mock-sent';
import { MessengerError, type TextRequest } from '../src/messenger-types';
import { SentMessenger } from '../src/messenger';
import { adminFor, approveTemplates, CALLER, messengerFor, startMock, templateFiles } from './standin';

const request = (overrides: Partial<TextRequest> = {}): TextRequest => ({
  to: CALLER,
  template: 'verification_code',
  parameters: { code: '482913' },
  idempotencyKey: 'call-1-code-1',
  ...overrides,
});

async function failure(action: Promise<unknown>): Promise<MessengerError> {
  try {
    await action;
  } catch (err) {
    assert.ok(err instanceof MessengerError, `expected a MessengerError, got ${String(err)}`);
    return err;
  }
  assert.fail('the call should have failed');
}

describe('SentMessenger against the mock Sent', () => {
  let mock: MockSent;
  let clock: ManualClock;

  beforeEach(async () => {
    clock = new ManualClock();
    mock = await startMock({ clock: clock.now });
    await approveTemplates(mock);
  });

  afterEach(() => mock.close());

  it('sends the code with the template, the number and the idempotency key, and reads the status back', async () => {
    const messenger = messengerFor(mock);
    const { messageId } = await messenger.sendText(request());

    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]?.to, CALLER);
    assert.equal(mock.messages[0]?.body, 'Your verification code is 482913. It expires in 5 minutes. Reply STOP to opt out.');
    const sent = mock.requests.find((entry) => entry.method === 'POST' && entry.path === '/v3/messages');
    assert.equal(sent?.headers['idempotency-key'], 'call-1-code-1');

    assert.deepEqual(await messenger.textStatus(messageId), { status: 'queued', price: null, reason: null });
    clock.advance(400);
    assert.equal((await messenger.textStatus(messageId)).status, 'sent');
    clock.advance(1_000);
    assert.deepEqual(await messenger.textStatus(messageId), { status: 'delivered', price: 0.0079, reason: null });
  });

  it('sends the link text with all four template values', async () => {
    const messenger = messengerFor(mock);
    await messenger.sendText(
      request({
        template: 'account_link',
        parameters: { customer_name: 'Dana', link_label: 'bill summary link', business_name: 'Brightline Fiber', link: 'https://brightline.example/bill/1001' },
        idempotencyKey: 'call-1-link-1',
      }),
    );
    assert.equal(
      mock.messages[0]?.body,
      'Hi Dana, as promised on your call, here is your bill summary link from Brightline Fiber: https://brightline.example/bill/1001 Thank you for calling.',
    );
  });

  it('reports a failed delivery with Sent\'s reason', async () => {
    const messenger = messengerFor(mock);
    const { messageId } = await messenger.sendText(request());
    mock.setMessageStatus(messageId, 'failed', { reasonCode: 'DELIVERY_007', reason: 'The carrier rejected the message' });
    assert.deepEqual(await messenger.textStatus(messageId), { status: 'failed', price: null, reason: 'DELIVERY_007: The carrier rejected the message' });
  });

  it('answers template_missing for an unknown template and for one that is not approved', async () => {
    const messenger = messengerFor(mock);
    const unknown = await failure(messenger.sendText(request({ template: 'no_such_template' })));
    assert.equal(unknown.kind, 'template_missing');
    assert.equal(unknown.code, 'RESOURCE_002');
    assert.equal(unknown.ambiguous, false);

    mock.addTemplate('draft_only', 'PENDING');
    const pending = await failure(messenger.sendText(request({ template: 'draft_only', parameters: { name: 'Dana' }, idempotencyKey: 'call-1-code-2' })));
    assert.equal(pending.kind, 'template_missing');
    assert.equal(pending.code, 'BUSINESS_005');
    assert.equal(mock.messages.length, 0);
  });

  it('answers rate_limit on a 429 and sends nothing', async () => {
    mock.fail({ path: '/v3/messages', kind: 'status', status: 429, times: 1 });
    const error = await failure(messengerFor(mock, { maxRetries: 0 }).sendText(request()));
    assert.equal(error.kind, 'rate_limit');
    assert.equal(error.code, 'BUSINESS_002');
    assert.equal(error.ambiguous, false);
    assert.equal(mock.messages.length, 0);
  });

  it('answers auth for a key Sent does not accept', async () => {
    const error = await failure(new SentMessenger({ apiKey: 'sk_wrong_key', baseURL: mock.restUrl, maxRetries: 0 }).sendText(request()));
    assert.equal(error.kind, 'auth');
    assert.equal(error.code, 'AUTH_002');
    assert.equal(error.ambiguous, false);
    assert.equal(mock.messages.length, 0);
  });

  it('marks a timeout as ambiguous, and the same key then finds the text Sent already accepted', async () => {
    mock.fail({ path: '/v3/messages', kind: 'delay', delayMs: 800, times: 1 });
    const messenger = messengerFor(mock, { timeoutMs: 150, maxRetries: 0 });
    const error = await failure(messenger.sendText(request()));
    assert.equal(error.kind, 'unavailable');
    assert.equal(error.code, 'timeout');
    assert.equal(error.ambiguous, true);
    assert.equal(mock.messages.length, 1, 'Sent acted before the client gave up');

    const retried = await messenger.sendText(request());
    assert.equal(retried.messageId, mock.messages[0]?.id);
    assert.equal(mock.messages.length, 1, 'the retry with the same key did not send again');
  });

  it('keeps one text when the SDK itself retries after a 503 that came after Sent acted', async () => {
    mock.fail({ path: '/v3/messages', kind: 'status', status: 503, afterEffect: true, times: 1 });
    const { messageId } = await messengerFor(mock, { maxRetries: 1 }).sendText(request());
    assert.equal(mock.messages.length, 1);
    assert.equal(messageId, mock.messages[0]?.id);
  });

  it('marks a 5xx and a cut connection as ambiguous', async () => {
    const messenger = messengerFor(mock, { maxRetries: 0 });
    mock.fail({ path: '/v3/messages', kind: 'status', status: 500, times: 1 });
    const server = await failure(messenger.sendText(request({ idempotencyKey: 'k-500' })));
    assert.equal(server.kind, 'unavailable');
    assert.equal(server.ambiguous, true);

    mock.fail({ path: '/v3/messages', kind: 'drop', times: 1 });
    const dropped = await failure(messenger.sendText(request({ idempotencyKey: 'k-drop' })));
    assert.equal(dropped.kind, 'unavailable');
    assert.equal(dropped.code, 'connection');
    assert.equal(dropped.ambiguous, true);
  });

  it('sends once when the same idempotency key is used twice, and refuses the key for a different text', async () => {
    const messenger = messengerFor(mock);
    const first = await messenger.sendText(request());
    const second = await messenger.sendText(request());
    assert.equal(second.messageId, first.messageId);
    assert.equal(mock.messages.length, 1);

    const reused = await failure(messenger.sendText(request({ parameters: { code: '000000' } })));
    assert.equal(reused.kind, 'rejected');
    assert.equal(reused.code, 'CONFLICT_005');
    assert.equal(mock.messages.length, 1);
  });

  it('is rejected, not ambiguous, for an opted out number, and the error never carries the full number', async () => {
    mock.optedOut.add(CALLER);
    const error = await failure(messengerFor(mock).sendText(request()));
    assert.equal(error.kind, 'rejected');
    assert.equal(error.code, 'BUSINESS_004');
    assert.equal(error.ambiguous, false);
    assert.ok(!error.message.includes(CALLER), error.message);
    assert.ok(error.message.includes('+1415***0142'), error.message);
  });

  it('treats an accepted answer without a message id as ambiguous', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { status: 'QUEUED', recipients: [] }, error: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const error = await failure(new SentMessenger({ apiKey: 'sk_any', baseURL, maxRetries: 0 }).sendText(request()));
      assert.equal(error.kind, 'unknown');
      assert.equal(error.ambiguous, true);
    } finally {
      server.close();
    }
  });

  it('answers a status read for an unknown message with a rejected error', async () => {
    const error = await failure(messengerFor(mock).textStatus('00000000-0000-4000-8000-00000000dead'));
    assert.equal(error.kind, 'rejected');
    assert.equal(error.code, 'RESOURCE_003');
  });
});

describe('SentAdmin template creation', () => {
  let mock: MockSent;

  beforeEach(async () => {
    mock = await startMock();
  });

  afterEach(() => mock.close());

  it('makes one template when the SDK retries a create that timed out', async () => {
    const [file] = templateFiles();
    assert.ok(file);
    mock.fail({ path: '/v3/templates', method: 'POST', kind: 'delay', delayMs: 800, times: 1 });
    const admin = adminFor(mock, { timeoutMs: 200, maxRetries: 1 });
    const created = await admin.createTemplate(file);
    assert.equal(created.name, file.name);
    assert.equal(mock.templates.length, 1, 'the retry carried the same idempotency key');
    assert.equal(mock.requests.filter((entry) => entry.method === 'POST' && entry.path === '/v3/templates').length, 2);
  });
});
