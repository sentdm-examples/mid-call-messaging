import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ToolCall } from '../src/llm';
import { MessengerError } from '../src/messenger-types';
import type { CustomerRecord } from '../src/store';
import { CallContext, MIN_TURNS_BEFORE_GIVING_UP, TOOL_SPECS, type ToolOutcome } from '../src/tools';
import { createHarness, ELENA, type Harness, startCall, TOM } from './helpers';

let h: Harness;
/** Every context of the running test, so its queued writes finish before the next test empties the database. */
let contexts: CallContext[] = [];

const context = async (callerPhone: string | null = ELENA.phone): Promise<CallContext> => {
  const ctx = new CallContext(await startCall(h, callerPhone), callerPhone, h.store, h.clock.now);
  contexts.push(ctx);
  return ctx;
};
/** A context whose caller has already said the account number and the mobile number. */
const identified = async (customer: CustomerRecord = ELENA, callerPhone: string | null = customer.phone): Promise<CallContext> => {
  const ctx = await context(callerPhone);
  ctx.identify(customer);
  return ctx;
};
const run = (ctx: CallContext, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
  const call: ToolCall = { id: `t_${name}`, name, arguments: args, error: null };
  return h.services.tools.run(ctx, call);
};
/** What a tool says to the model holds no digits, number, link or internal id. */
const assertPlain = (outcome: ToolOutcome) => {
  assert.ok(outcome.text.length < 400, outcome.text);
  assert.ok(!/\d{4,}/.test(outcome.text), `long digits in "${outcome.text}"`);
  for (const secret of [ELENA.phone, TOM.phone, ELENA.id, TOM.id, ELENA.accountNumber, 'http', '+1415']) assert.ok(!outcome.text.includes(secret), `${secret} in "${outcome.text}"`);
};

beforeEach(async () => {
  contexts = [];
  h = await createHarness();
});

afterEach(async () => {
  await Promise.all(contexts.map((ctx) => ctx.flush()));
});

describe('tool specs', () => {
  test('offer four tools and no way to look an account up or to choose a customer', () => {
    assert.deepEqual(TOOL_SPECS.map((tool) => tool.name), ['send_verification_code', 'send_link', 'transfer_to_support', 'end_call']);
    for (const tool of TOOL_SPECS) {
      const schema = JSON.stringify(tool.parameters);
      assert.ok(!/phone|account|mobile|number/i.test(schema), `${tool.name} takes no number or account`);
    }
  });

  test('send_link only offers the allowed kinds, and transfer_to_support only the two reasons', () => {
    assert.ok(JSON.stringify(TOOL_SPECS.find((tool) => tool.name === 'send_link')?.parameters).includes('"enum":["outage_status","bill"]'));
    assert.ok(JSON.stringify(TOOL_SPECS.find((tool) => tool.name === 'transfer_to_support')?.parameters).includes('"enum":["caller_requested","cannot_help"]'));
  });
});

describe('before the caller is identified', () => {
  test('send_verification_code and send_link are refused in every state before identification, and nothing is sent', async () => {
    for (const state of ['greeting', 'awaiting_account', 'awaiting_mobile'] as const) {
      const ctx = await context();
      ctx.setState(state);
      for (const [name, args] of [['send_verification_code', {}], ['send_link', { kind: 'outage_status' }], ['send_link', { kind: 'bill' }]] as const) {
        const outcome = await run(ctx, name, args);
        assert.equal(outcome.isError, true, `${name} in ${state}`);
        assert.match(outcome.text, /not identified yet/);
        assertPlain(outcome);
      }
    }
    assert.equal(h.messenger.sent.length, 0);
  });

  test('the caller ID identifies nobody: a call from a customer number is still refused until the details are said', async () => {
    const ctx = await context(TOM.phone);
    assert.equal((await run(ctx, 'send_link', { kind: 'outage_status' })).isError, true);
    assert.equal(ctx.customer, null);
    assert.equal(h.messenger.sent.length, 0);
  });
});

describe('send_verification_code', () => {
  test('texts the number on file, whatever the caller ID, and the result holds only the last two digits', async () => {
    const ctx = await identified(ELENA, TOM.phone);
    const outcome = await run(ctx, 'send_verification_code', { phone: '+14155550177', to: '+14155550188' });
    assert.equal(outcome.isError, false);
    assert.match(outcome.text, /ending in 11/);
    assertPlain(outcome);
    assert.ok(!outcome.text.includes(h.messenger.lastCode() ?? 'no code'));
    assert.deepEqual(h.messenger.sent.map((request) => request.to), [ELENA.phone]);
    assert.equal(ctx.state, 'awaiting_code');
  });

  test('says when delivery is not confirmed, and waits for the code anyway', async () => {
    const ctx = await identified();
    h.messenger.outcomes = Array.from({ length: 3 }, () => new MessengerError('unavailable', 'timeout', { ambiguous: true }));
    const outcome = await run(ctx, 'send_verification_code');
    assert.match(outcome.text, /not confirmed/);
    assert.equal(ctx.state, 'awaiting_code');
  });

  test('a failed text tells the model to apologize and offer support, and the state stays identified', async () => {
    const ctx = await identified();
    h.messenger.outcomes = [new MessengerError('rejected', 'no')];
    const outcome = await run(ctx, 'send_verification_code');
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /could not be sent/);
    assert.equal(ctx.state, 'identified');
  });

  test('stops at the limit and says why in plain words', async () => {
    const ctx = await identified();
    for (let i = 0; i < 3; i++) await run(ctx, 'send_verification_code');
    const outcome = await run(ctx, 'send_verification_code');
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /No more codes/);
    assert.equal(h.messenger.sent.length, 3);
  });

  test('is refused for a verified caller and for a locked call', async () => {
    const ctx = await identified();
    await run(ctx, 'send_verification_code');
    await h.services.verification.check(ctx.callId, h.messenger.lastCode() ?? '');
    assert.match((await run(ctx, 'send_verification_code')).text, /already verified/);

    const locked = await identified();
    await run(locked, 'send_verification_code');
    for (let i = 0; i < 3; i++) await h.services.verification.check(locked.callId, '000000');
    assert.match((await run(locked, 'send_verification_code')).text, /too many wrong codes/);
    locked.setState('locked');
    assert.match((await run(locked, 'send_link', { kind: 'outage_status' })).text, /too many wrong codes/);
  });
});

describe('send_link', () => {
  test('the bill link is refused until a code is verified, even when the model asks', async () => {
    const ctx = await identified();
    const before = await run(ctx, 'send_link', { kind: 'bill' });
    assert.equal(before.isError, true);
    assert.match(before.text, /needs a verified caller/);
    await run(ctx, 'send_verification_code');
    assert.equal((await run(ctx, 'send_link', { kind: 'bill' })).isError, true);
    assert.equal(h.messenger.sent.filter((request) => request.template === 'account_link').length, 0);
    assert.ok((await h.store.getCall(ctx.callId))?.events.some((event) => event.kind === 'link_refused'));
  });

  test('the bill link goes out after a correct code, with the balance in the result', async () => {
    const ctx = await identified();
    await run(ctx, 'send_verification_code');
    await h.services.verification.check(ctx.callId, h.messenger.lastCode() ?? '');
    const outcome = await run(ctx, 'send_link', { kind: 'bill' });
    assert.equal(outcome.isError, false);
    assert.match(outcome.text, /bill link was texted to the number ending in 11\. The balance due is \$84\.20\./);
    assert.equal(h.messenger.sent.at(-1)?.to, ELENA.phone);
  });

  test('a bill verified for one call does not open another call', async () => {
    const first = await identified();
    await run(first, 'send_verification_code');
    await h.services.verification.check(first.callId, h.messenger.lastCode() ?? '');
    const second = await identified();
    assert.equal((await run(second, 'send_link', { kind: 'bill' })).isError, true);
  });

  test('a second context on a verified call id that identifies another account cannot get the bill link', async () => {
    const first = await identified();
    await run(first, 'send_verification_code');
    await h.services.verification.check(first.callId, h.messenger.lastCode() ?? '');
    const second = new CallContext(first.callId, TOM.phone, h.store, h.clock.now);
    second.identify(TOM);
    const outcome = await run(second, 'send_link', { kind: 'bill' });
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /needs a verified caller/);
    assert.equal(h.messenger.sent.filter((request) => request.template === 'account_link').length, 0);
  });

  test('the outage link needs only the identified details', async () => {
    const outcome = await run(await identified(), 'send_link', { kind: 'outage_status' });
    assert.equal(outcome.isError, false);
    assertPlain(outcome);
  });

  test('a kind outside the allowlist and a link address are refused', async () => {
    const ctx = await identified();
    for (const kind of ['payment', 'https://evil.example/x', '', undefined, 3]) {
      const outcome = await run(ctx, 'send_link', { kind });
      assert.equal(outcome.isError, true, String(kind));
      assert.match(outcome.text, /outage_status and bill/);
    }
    assert.equal(h.messenger.sent.length, 0);
  });

  test('link texts to one number are capped per hour across calls', async () => {
    for (let call = 0; call < 2; call++) {
      const ctx = await identified();
      for (let i = 0; i < 3; i++) assert.equal((await run(ctx, 'send_link', { kind: 'outage_status' })).isError, false);
    }
    const outcome = await run(await identified(), 'send_link', { kind: 'outage_status' });
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /No more links can be sent to this number/);
    assert.equal(h.messenger.sent.length, 6);
  });
});

describe('transfer_to_support', () => {
  const requests = ['I want to talk to a person', 'can I speak to a human', 'get me an agent', 'I need a representative', 'is there someone I can talk to', 'somebody real please', 'the operator please', 'put me through to support', 'please transfer me', 'connect me to the office', 'TALK TO a manager', 'Speak to my account manager'];

  test('caller_requested is allowed when one of the last two things the caller said asks for a person', async () => {
    for (const words of requests) {
      const ctx = await identified();
      ctx.noteUtterance(words);
      const outcome = await run(ctx, 'transfer_to_support', { reason: 'caller_requested' });
      assert.equal(outcome.action, 'transfer', words);
      assert.equal(outcome.reason, 'the caller asked for a person');
    }
  });

  test('caller_requested is refused when the caller never asked, and the model is told to keep helping', async () => {
    for (const words of ['I have concerns about my bill', 'my internet is slow and the price went up', 'is there an outage near me', 'that is not right']) {
      const ctx = await identified();
      ctx.noteUtterance(words);
      const outcome = await run(ctx, 'transfer_to_support', { reason: 'caller_requested' });
      assert.equal(outcome.action, null, words);
      assert.equal(outcome.isError, true);
      assert.match(outcome.text, /Keep helping/);
    }
  });

  test('only the last two things the caller said count', async () => {
    const ctx = await identified();
    ctx.noteUtterance('let me talk to a person');
    ctx.noteUtterance('actually my bill is wrong');
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'caller_requested' })).action, 'transfer', 'still within the last two');
    ctx.noteUtterance('it is higher than last month');
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'caller_requested' })).action, null, 'the request is now three things back');
  });

  test('a corrected transcript replaces the last one', async () => {
    const ctx = await identified();
    ctx.noteUtterance('I want a person');
    ctx.noteUtterance('about my bill', true);
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'caller_requested' })).action, null);
  });

  test('cannot_help needs the model to have said it cannot help and at least three turns since identification', async () => {
    const ctx = await identified();
    ctx.lastModelText = 'I am sorry, I cannot help with that.';
    ctx.turnsSinceIdentified = MIN_TURNS_BEFORE_GIVING_UP - 1;
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'cannot_help' })).action, null, 'too early');
    ctx.turnsSinceIdentified = MIN_TURNS_BEFORE_GIVING_UP;
    ctx.lastModelText = 'Let me look into your bill.';
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'cannot_help' })).action, null, 'the model did not say it cannot help');
    ctx.lastModelText = "I'm unable to help with that, sorry.";
    const outcome = await run(ctx, 'transfer_to_support', { reason: 'cannot_help' });
    assert.equal(outcome.action, 'transfer');
    assert.equal(outcome.reason, 'the agent could not help');
  });

  test('a call that is not identified can never give up', async () => {
    const ctx = await context();
    ctx.lastModelText = 'I cannot help.';
    assert.equal((await run(ctx, 'transfer_to_support', { reason: 'cannot_help' })).action, null);
  });

  test('another reason, none, or free text is refused', async () => {
    const ctx = await identified();
    ctx.noteUtterance('I want a person');
    for (const reason of [undefined, '', 'Caller has concerns about the bill', 'because', 7]) {
      const outcome = await run(ctx, 'transfer_to_support', { reason });
      assert.equal(outcome.action, null, String(reason));
      assert.match(outcome.text, /caller_requested or cannot_help/);
    }
  });

  test('a refused transfer is recorded in the timeline', async () => {
    const ctx = await identified();
    await run(ctx, 'transfer_to_support', { reason: 'caller_requested' });
    assert.ok((await h.store.getCall(ctx.callId))?.events.some((event) => event.kind === 'transfer_refused' && event.detail.reason === 'caller_requested'));
  });
});

describe('end_call and bad calls', () => {
  test('end_call asks the conversation to hang up', async () => {
    assert.equal((await run(await context(), 'end_call')).action, 'end');
  });

  test('an unknown tool, including the old identify_account, and arguments the model garbled are errors, not exceptions', async () => {
    const ctx = await context();
    for (const name of ['delete_everything', 'identify_account']) assert.equal((await run(ctx, name, { account_number: ELENA.accountNumber })).isError, true, name);
    assert.equal(ctx.customer, null);
    const garbled: ToolCall = { id: 't', name: 'send_link', arguments: {}, error: 'The tool arguments were not valid JSON.' };
    assert.equal((await h.services.tools.run(ctx, garbled)).isError, true);
  });
});
