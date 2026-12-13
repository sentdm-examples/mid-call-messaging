import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Agent, Refused } from '@sentdm/voice-agents';
import type { MockSent } from '../scripts/mock-sent';
import { signBody } from '../scripts/sign';
import { CALLER, runAgent, silentLogger, startMock, SUPPORT, VOICE_NUMBER } from './standin';

describe('the mock Sent voice agent protocol', () => {
  let mock: MockSent;
  let agentId: string;

  beforeEach(async () => {
    mock = await startMock();
    const agent = mock.addAgent({ name: 'Test agent', session_type: 'text', transfer_targets: [{ kind: 'number', value: SUPPORT }] });
    agentId = agent.id as string;
    mock.addNumber(VOICE_NUMBER, agentId);
  });

  afterEach(() => mock.close());

  it('shows an SDK agent the say and transfer frames of a call', async () => {
    const running = await runAgent(mock, agentId, {
      onStart: (session) => session.say('Thanks for calling Brightline Fiber.'),
      onSaid: async (session, said) => {
        if (said.text.includes('person')) {
          session.say('I will put you through to support.');
          await session.transfer(SUPPORT);
        } else {
          session.say(`You said: ${said.text}`);
        }
      },
    });
    try {
      const record = await mock.call({ from: CALLER, said: ['my router is blinking', 'I want to talk to a person'] });

      assert.deepEqual(record.says, ['Thanks for calling Brightline Fiber.', 'You said: my router is blinking', 'I will put you through to support.']);
      assert.equal(record.to, VOICE_NUMBER);
      assert.deepEqual(record.tools.map((tool) => [tool.name, tool.ok]), [['transfer', true]]);
      assert.equal(record.transferredTo, SUPPORT);
      assert.equal(record.ended?.reason, 'transferred');
      const types = record.frames.map((entry) => entry.frame.type);
      assert.deepEqual(types, ['session.start', 'agent.say', 'user.said', 'agent.say', 'user.said', 'agent.say', 'tool.call', 'tool.result', 'session.end']);
      assert.equal((await running.agent.firstEnd).reason, 'transferred');
      assert.deepEqual(running.problems, []);
    } finally {
      await running.stop();
    }
  });

  it('hands the caller number to the agent and joins a reply that was sent in pieces', async () => {
    let seenFrom: unknown;
    const running = await runAgent(mock, agentId, {
      onStart: (session) => {
        seenFrom = session.from;
      },
      onSaid: (session) => {
        session.say('Your code is', { last: false });
        session.say('on its way.');
      },
    });
    try {
      const record = await mock.call({ from: CALLER, said: ['hello'] });
      assert.deepEqual(seenFrom, { kind: 'number', value: CALLER });
      assert.deepEqual(record.says, ['Your code is on its way.']);
    } finally {
      await running.stop();
    }
  });

  it('gives an anonymous party to a caller who withholds the number', async () => {
    let seenFrom: unknown;
    const running = await runAgent(mock, agentId, {
      onStart: (session) => {
        seenFrom = session.from;
      },
    });
    try {
      await mock.call({ from: null, said: [] });
      assert.deepEqual(seenFrom, { kind: 'anonymous' });
    } finally {
      await running.stop();
    }
  });

  it('answers a hangup tool and ends the session as agent_hung_up', async () => {
    const running = await runAgent(mock, agentId, {
      onSaid: async (session) => {
        session.say('Goodbye.');
        await session.hangup();
      },
    });
    try {
      const record = await mock.call({ from: CALLER, said: ['bye'] });
      assert.equal(record.agentHungUp, true);
      assert.equal(record.ended?.reason, 'agent_hung_up');
      assert.deepEqual(record.says, ['Goodbye.']);
    } finally {
      await running.stop();
    }
  });

  it('tells the agent when the caller hangs up', async () => {
    const running = await runAgent(mock, agentId, { onStart: (session) => session.say('Hello.') });
    try {
      const handle = await mock.startCall({ from: CALLER });
      await handle.hangUp();
      await handle.waitForEnd();
      assert.equal(handle.record.ended?.reason, 'caller_hung_up');
      assert.equal((await running.agent.firstEnd).reason, 'caller_hung_up');
    } finally {
      await running.stop();
    }
  });

  it('refuses a transfer to a number the agent may not use, and a transfer that does not connect', async () => {
    const results: Array<{ ok: boolean; code?: string }> = [];
    const running = await runAgent(mock, agentId, {
      onSaid: async (session, said) => {
        const result = await session.transfer(said.text === 'elsewhere' ? '+14155550111' : SUPPORT);
        results.push({ ok: result.ok, ...(result.error && { code: result.error.code }) });
        session.say(result.ok ? 'Transferring.' : 'I could not transfer you.');
      },
    });
    try {
      const record = await mock.call({ from: CALLER, said: ['elsewhere'], hangUp: false });
      assert.deepEqual(results, [{ ok: false, code: 'target_not_allowed' }]);
      assert.equal(record.ended, null, 'the caller stays with the agent');
      assert.deepEqual(record.says, ['I could not transfer you.']);

      const second = await mock.call({ from: CALLER, said: ['support'], transferConnects: false });
      assert.deepEqual(results.at(-1), { ok: false, code: 'failed' });
      assert.equal(second.ended?.reason, 'caller_hung_up');
    } finally {
      await running.stop();
    }
  });

  it('refuses a tool that the agent record does not list', async () => {
    const bare = mock.addAgent({ name: 'No transfer', session_type: 'text' });
    mock.addNumber('+14155550188', bare.id as string);
    const results: string[] = [];
    const running = await runAgent(mock, bare.id as string, {
      onSaid: async (session) => {
        results.push((await session.transfer(SUPPORT)).error?.code ?? 'ok');
      },
    });
    try {
      await mock.call({ from: CALLER, to: '+14155550188', said: ['help'], hangUp: false, turnTimeoutMs: 500 });
      assert.deepEqual(results, ['tool_not_allowed']);
    } finally {
      await running.stop();
    }
  });

  it('refuses a connection with a wrong key or an unknown agent, as Sent does', async () => {
    const wrongKey = new Agent({ apiKey: 'sk_wrong', agentId, url: mock.wsUrl, logger: silentLogger() });
    await assert.rejects(wrongKey.run(), (err: unknown) => err instanceof Refused && err.status === 401);

    const unknown = new Agent({ apiKey: mock.apiKey, agentId: 'agent_00000000-0000-4000-8000-0000000000ff', url: mock.wsUrl, logger: silentLogger() });
    await assert.rejects(unknown.run(), (err: unknown) => err instanceof Refused && err.status === 404);
  });
});

describe('the mock Sent webhooks', () => {
  let mock: MockSent;
  let receiver: Server;
  let received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }>;
  let url: string;

  beforeEach(async () => {
    mock = await startMock();
    received = [];
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhooks/sent`;
  });

  afterEach(async () => {
    receiver.close();
    await mock.close();
  });

  it('signs with the documented scheme', () => {
    // Computed with `openssl dgst -sha256 -mac HMAC` on `msg_test_1.1765368000.{"field":"message"}`, not with this repo's code.
    const secret = 'whsec_bW9jay1zZWNyZXQta2V5LTAxMjM0NTY3ODk=';
    assert.equal(signBody(secret, 'msg_test_1', 1765368000, '{"field":"message"}'), 'v1,cB74hZXe4R9aQYTo8YaPzAGBCuY6YtpOfizkhRHhvPM=');
  });

  it('posts a message status event that a receiver can verify, with the text and the status of the message', async () => {
    mock.addTemplate('verification_code');
    const res = await fetch(`${mock.restUrl}/v3/webhooks`, {
      method: 'POST',
      headers: { 'x-api-key': mock.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ display_name: 'Receiver', endpoint_url: url, event_types: ['message'] }),
    });
    assert.equal(res.status, 201);
    const created = (await res.json()) as { data: { signing_secret: string } };
    assert.match(created.data.signing_secret, /^whsec_/);

    const send = await fetch(`${mock.restUrl}/v3/messages`, {
      method: 'POST',
      headers: { 'x-api-key': mock.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ to: [CALLER], template: { name: 'verification_code', parameters: { name: 'Dana' } } }),
    });
    assert.equal(send.status, 202);
    const messageId = mock.messages[0]?.id as string;
    mock.setMessageStatus(messageId, 'delivered');

    assert.deepEqual(await mock.deliverMessageEvent(messageId), [{ url, status: 200 }]);
    const [delivery] = received;
    assert.ok(delivery);
    const id = String(delivery.headers['webhook-id']);
    const timestamp = String(delivery.headers['webhook-timestamp']);
    const key = Buffer.from(created.data.signing_secret.replace(/^whsec_/, ''), 'base64');
    const expected = `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${delivery.body}`).digest('base64')}`;
    assert.equal(delivery.headers['webhook-signature'], expected);

    const event = JSON.parse(delivery.body) as { field: string; event: string; payload: { message_id: string; message_status: string; body: string } };
    assert.equal(event.field, 'message');
    assert.equal(event.event, 'message.delivered');
    assert.equal(event.payload.message_id, messageId);
    assert.equal(event.payload.message_status, 'DELIVERED');
  });
});
