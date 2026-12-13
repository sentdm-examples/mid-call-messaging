import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { Party, Session, SessionEnd, UserSaid } from '@sentdm/voice-agents';
import { callerNumber, createAgent, type MidCallAgent, type SessionLike } from '../src/agent';
import { createHarness, ELENA, FakeTimers, type Harness, say, SUPPORT, spell, TOM, useTools } from './helpers';

const VOICE = '+14155550100';
const CODE = '482915';

class FakeSession implements SessionLike {
  readonly said: string[] = [];
  readonly sayOptions: ({ last?: boolean; interruptible?: boolean } | undefined)[] = [];
  readonly transfers: string[] = [];
  hungUp = false;
  transferOk = true;

  constructor(
    readonly id: string,
    readonly callId: string,
    readonly from: Party,
  ) {}

  say(text: string, options?: { last?: boolean; interruptible?: boolean }): void {
    this.said.push(text);
    this.sayOptions.push(options);
  }

  async transfer(to: string): Promise<{ ok: boolean }> {
    this.transfers.push(to);
    if (!this.transferOk) throw new Error('the session ended');
    return { ok: true };
  }

  async hangup(): Promise<unknown> {
    this.hungUp = true;
    return { ok: true };
  }
}

/** The SDK calls the handlers with its own Session. These tests pass a structural stand in. */
const asSession = (session: FakeSession) => session as unknown as Session;
const said = (session: FakeSession, text: string, correction?: boolean): UserSaid => ({ type: 'user.said', session_id: session.id, text, ...(correction !== undefined && { correction }) });
const ended = (session: FakeSession, reason: string): SessionEnd => ({ type: 'session.end', session_id: session.id, reason, duration_ms: 1000 });

let h: Harness;
let agent: MidCallAgent;

const setup = async (script: Parameters<typeof createHarness>[0] = {}) => {
  h = await createHarness({ randomInt: () => 482915, ...script });
  agent = createAgent(h.services, { timers: new FakeTimers() });
};

/** The caller says something and the agent finishes answering. */
const caller = async (session: FakeSession, text: string, correction?: boolean) => {
  await agent.onUserSaid(asSession(session), said(session, text, correction));
  await agent.conversationFor(session.id)?.idle();
};

beforeEach(() => setup());

describe('callerNumber', () => {
  test('uses the number of a phone caller and nothing else', () => {
    assert.equal(callerNumber({ kind: 'number', value: '+14155550111' }, '+1'), ELENA.phone);
    assert.equal(callerNumber({ kind: 'number', value: '(415) 555-0111' }, '+1'), ELENA.phone);
    assert.equal(callerNumber({ kind: 'user', value: 'browser-visitor-1' }, '+1'), null);
    assert.equal(callerNumber({ kind: 'anonymous' }, '+1'), null);
    assert.equal(callerNumber({ kind: 'number', value: 'private' }, '+1'), null);
  });
});

describe('a call through the agent', () => {
  test('asks for the account number, takes both details, and runs the code flow to the bill link, with digits the model never sees', async () => {
    await setup({
      script: [
        say('And the mobile number on the account?'),
        say('Thanks. How can I help?'),
        useTools('', ['send_verification_code']),
        say('I texted a code to the number ending in 11.'),
        useTools('', ['send_link', { kind: 'bill' }]),
        say('The bill link is on its way.'),
      ],
    });
    const session = new FakeSession('sess_1', 'call_agent_1', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(session));
    assert.match(session.said[0] ?? '', /AI assistant.*8 digit account number/);
    assert.equal(agent.activeCalls, 1);

    await caller(session, spell(ELENA.accountNumber));
    await caller(session, 'yes');
    await caller(session, spell(ELENA.phone.slice(-10)));
    await caller(session, 'yes');
    await caller(session, 'I need my bill');
    await caller(session, spell(CODE));

    assert.equal(session.said.at(-1), 'The bill link is on its way.');
    assert.equal(h.messenger.sent.at(-1)?.template, 'account_link');
    assert.equal(h.messenger.sent.at(-1)?.to, ELENA.phone);
    for (const secret of [CODE, ELENA.accountNumber, ELENA.phone.slice(-10)]) assert.ok(!h.llm.seen.includes(secret), secret);
    assert.equal((await h.store.getCall('call_agent_1'))?.callerMasked, '+1415***0111');
    assert.ok(!JSON.stringify((await h.store.getCall('call_agent_1'))).includes(ELENA.phone));

    await agent.onSessionEnd(asSession(session), ended(session, 'caller_hangup'));
    assert.equal(agent.activeCalls, 0);
    assert.equal((await h.store.getCall('call_agent_1'))?.endReason, 'caller_hangup');
  });

  test('texts go to the number on file for the details said, not to the number the call comes from', async () => {
    await setup({ script: [say('And the mobile number?'), say('Thanks.'), useTools('', ['send_link', { kind: 'outage_status' }]), say('Sent.')] });
    const session = new FakeSession('sess_2', 'call_agent_2', { kind: 'number', value: TOM.phone });
    await agent.onSessionStart(asSession(session));
    await caller(session, spell(ELENA.accountNumber));
    await caller(session, 'yes');
    await caller(session, spell(ELENA.phone.slice(-10)));
    await caller(session, 'yes');
    await caller(session, 'is there an outage');
    assert.deepEqual(h.messenger.sent.map((request) => request.to), [ELENA.phone]);
  });

  test('a call from the number of a customer is not identified by that number: nothing can be sent until the details are said', async () => {
    await setup({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }]), say('I need your details first.')] });
    const session = new FakeSession('sess_3', 'call_agent_3', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(session));
    await caller(session, 'text me a code please');
    assert.equal(h.messenger.sent.length, 0);
    assert.equal(agent.conversationFor('sess_3')?.ctx.customer, null);
  });

  test('a call from the browser, whether it shows as an app user or as the voice number, is asked for the same two details', async () => {
    for (const from of [{ kind: 'user', value: 'web-visitor' }, { kind: 'number', value: VOICE }, { kind: 'anonymous' }] as Party[]) {
      const session = new FakeSession(`sess_b_${from.kind}`, `call_agent_b_${from.kind}`, from);
      await agent.onSessionStart(asSession(session));
      assert.match(session.said[0] ?? '', /8 digit account number/);
      assert.equal(agent.conversationFor(session.id)?.ctx.state, 'awaiting_account');
      assert.equal(agent.conversationFor(session.id)?.ctx.customer, null);
    }
  });

  test('every line goes to the session as not interruptible by default, and fillers always', async () => {
    await setup({ script: [say('Hello there.')] });
    const session = new FakeSession('sess_4', 'call_agent_4', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(session));
    await caller(session, 'hello');
    assert.deepEqual(session.sayOptions, [{ interruptible: false }, { interruptible: false }]);

    await setup({ env: { SPEECH_INTERRUPTIBLE: 'true' }, script: [say('Hello there.')] });
    const open = new FakeSession('sess_5', 'call_agent_5', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(open));
    await caller(open, 'hello');
    assert.deepEqual(open.sayOptions, [{ interruptible: true }, { interruptible: true }]);
  });

  test('a correction from Sent replaces the earlier words', async () => {
    await setup({ script: [say('Sure, the outage.')] });
    const session = new FakeSession('sess_6', 'call_agent_6', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(session));
    agent.hear(session, { text: 'I want to pay', correction: false });
    agent.hear(session, { text: 'I want an outage update', correction: true });
    await agent.conversationFor('sess_6')?.idle();
    const sent = h.llm.calls.flatMap((call) => call.messages.map((message) => message.text)).join(' ');
    assert.match(sent, /outage update/);
  });

  test('a caller who asks for a person goes to the support line, and a transfer the session refuses is reported as not connected', async () => {
    await setup({ script: [useTools('', ['transfer_to_support', { reason: 'caller_requested' }]), say('Sorry, that did not work.')] });
    const session = new FakeSession('sess_7', 'call_agent_7', { kind: 'number', value: ELENA.phone });
    session.transferOk = false;
    await agent.onSessionStart(asSession(session));
    await caller(session, 'a person please');
    assert.deepEqual(session.transfers, [SUPPORT]);
    assert.equal((await h.store.getCall('call_agent_7'))?.transferred, false);
    assert.equal(session.said.at(-1), 'Sorry, that did not work.');
  });

  test('a lost session is recorded as an unreachable agent', async () => {
    const session = new FakeSession('sess_8', 'call_agent_8', { kind: 'number', value: ELENA.phone });
    await agent.onSessionStart(asSession(session));
    await agent.onSessionLost(asSession(session));
    assert.equal((await h.store.getCall('call_agent_8'))?.endReason, 'agent_unreachable');
    assert.equal(agent.activeCalls, 0);
  });

  test('speech for a session the agent does not know is ignored', async () => {
    const session = new FakeSession('sess_unknown', 'call_x', { kind: 'number', value: ELENA.phone });
    await agent.onUserSaid(asSession(session), said(session, 'hello'));
    assert.equal(h.llm.calls.length, 0);
  });
});

describe('the connection to Sent', () => {
  test('logs the heartbeat interval Sent chose and the time after which a silent connection is closed', async () => {
    await agent.onConnected({ type: 'connection.ready', protocol_version: '1.0.0', heartbeat_interval_ms: 5000, max_sessions: 50 });
    assert.ok(h.logs.some((line) => line.includes('Heartbeat every 5000 ms') && line.includes('closed after 15000 ms')), h.logs.join('\n'));
  });
});
