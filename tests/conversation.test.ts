import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { asksForCredentials, Conversation, parseAnswer, readDigits, speechClean } from '../src/conversation';
import { type Completion, LLMError } from '../src/llm';
import { buildGreeting, buildPrompt } from '../src/prompt';
import { redactDigits } from '../src/store';
import { createHarness, ELENA, FakePort, FakeTimers, type Harness, hear, identified, type Live, say, SUPPORT, spell, startConversation, TOM, useTools } from './helpers';

const CODE = '482915';
const ACCOUNT = ELENA.accountNumber;
const MOBILE = ELENA.phone.slice(-10);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const ASK_MOBILE = 'Identity check: the account number was received. Ask for the mobile number on the account.';
const MATCH = 'Identity check: the details match. The number on file ends in 11. There is an outage in the Maple Hill area.';
const MISMATCH = (left: number) => `Identity check: those details do not match, ${left} ${left === 1 ? 'attempt' : 'attempts'} left. Ask for the account number again.`;

/** A call that has just started: the greeting is spoken and the server waits for the account number. */
async function started(extra: Parameters<typeof createHarness>[0] = {}, options: Parameters<typeof startConversation>[1] = {}): Promise<{ h: Harness; live: Live }> {
  const h = await createHarness(extra);
  const live = await startConversation(h, options);
  await live.conversation.idle();
  return { h, live };
}

/** A call whose caller is identified as Elena, so a test can start from there. */
async function identifiedCall(extra: Parameters<typeof createHarness>[0] = {}): Promise<{ h: Harness; live: Live }> {
  const call = await started(extra);
  identified(call.live);
  await call.live.conversation.idle();
  return call;
}

/** A harness whose code is always 482915, with the caller at the point of reading the code back. */
async function awaitingCode(extra: Parameters<typeof createHarness>[0] = {}, script: Completion[] = []): Promise<{ h: Harness; live: Live }> {
  const call = await identifiedCall({ randomInt: () => 482915, script: [useTools('', ['send_verification_code']), say('I texted a code. Please read it to me.'), ...script], ...extra });
  await hear(call.live, 'I want to see my bill please');
  assert.equal(call.live.conversation.ctx.state, 'awaiting_code');
  return call;
}

/** Says the account number, confirms the read back, then the mobile number, and confirms that. The model answers after each yes. */
async function sayDetails(live: Live, account: string, mobile: string): Promise<void> {
  await hear(live, spell(account));
  await hear(live, 'yes');
  await hear(live, spell(mobile));
  await hear(live, 'yes');
}

describe('readDigits', () => {
  const table: [string, string][] = [
    ['four eight two nine one five', '482915'],
    ['Four, eight, two, nine, one, five.', '482915'],
    ['4 8 2 9 1 5', '482915'],
    ['482915', '482915'],
    ['482 915', '482915'],
    ['4-8-2-9-1-5', '482915'],
    ['uh the code is um four eight two nine one five thanks', '482915'],
    ['oh four oh two nine one', '040291'],
    ['four zero two nine one oh', '402910'],
    ['four oh two nine one five', '402915'],
    ['O four O two nine one', '040291'],
    ['oh, four eight two nine one five', '482915'],
    ['oh four eight two nine one five', '482915'],
    ['four eight two nine one five oh', '482915'],
    ['double four two one one nine', '442119'],
    ['triple nine one two three', '999123'],
    ['nought one two three four five', '012345'],
  ];
  for (const [speech, digits] of table) {
    test(`reads "${speech}"`, () => {
      const reading = readDigits(speech);
      assert.equal(reading.digits, digits);
      assert.equal(reading.found, true);
    });
  }

  test('finds nothing in speech without digits', () => {
    for (const speech of ['I did not get a text', 'can you send it again', 'oh dear, I see', '']) {
      const reading = readDigits(speech);
      assert.deepEqual([reading.digits, reading.found], ['', false], speech);
    }
  });

  test('a leading oh that is part of a longer number is kept up to the limit of that number', () => {
    assert.equal(readDigits('oh four two eight one seven three five', 8).digits, '04281735');
    assert.equal(readDigits('oh four two eight one seven three five nine', 8).digits, '42817359');
    assert.equal(readDigits('one four one five five five five zero one one one', 15).digits, '14155550111');
  });
});

describe('speechClean', () => {
  test('removes markdown and dashes and shortens at a sentence end', () => {
    assert.equal(speechClean('**Sure** \u2014 one moment, `ok`'), 'Sure, one moment, ok');
    const long = `${'This is a sentence. '.repeat(80)}`;
    const cleaned = speechClean(long);
    assert.ok(cleaned.length <= 900);
    assert.ok(cleaned.endsWith('.'));
  });
});

describe('redactDigits', () => {
  test('hides long digit runs and keeps a masked number readable', () => {
    assert.equal(redactDigits('code 482915, account 40281735, number +1415***0111'), 'code [digits], account [digits], number +1415***0111');
  });
});

describe('the greeting and the first steps', () => {
  test('the agent says it is an AI and asks for the 8 digit account number, and the call waits for it', async () => {
    const { h, live } = await started();
    assert.match(live.port.said[0] ?? '', /AI assistant/);
    assert.match(live.port.said[0] ?? '', /Please tell me your 8 digit account number\.$/);
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
    assert.equal((await h.store.getCall(live.callId))?.state, 'awaiting_account');
    assert.equal(buildGreeting({ businessName: 'Brightline Fiber' }), live.port.said[0]);
  });

  test('the caller ID is logged and identifies nobody, even when it is the number of a customer', async () => {
    const { h, live } = await started({}, { callerPhone: ELENA.phone });
    const call = (await h.store.getCall(live.callId));
    assert.deepEqual(call?.events.map((event) => [event.kind, event.detail]), [['call_started', { callerId: 'present' }]]);
    assert.equal(live.conversation.ctx.customer, null);
    assert.equal(call?.customerId, null);
    const withheld = await started({}, { callerPhone: null });
    assert.deepEqual((await withheld.h.store.getCall(withheld.live.callId))?.events[0]?.detail, { callerId: 'absent' });
  });

  test('the prompt asks for the account number, then the mobile number, in the words of the plan, and keeps replies short', () => {
    const prompt = buildPrompt({ businessName: 'Brightline Fiber' });
    assert.match(prompt, /Please tell me your 8 digit account number\./);
    assert.match(prompt, /And the mobile number on the account\?/);
    assert.match(prompt, /two short sentences/);
    assert.match(prompt, /Never transfer the call unless the caller asks for a person/);
    assert.match(prompt, /do not match/);
    assert.ok(!/identify_account|BROWSER|demo/i.test(prompt));
  });
});

describe('the account number and the mobile number', () => {
  test('the server takes both, reads each back, the model is told only neutral outcomes, and the caller is identified', async () => {
    const { h, live } = await started({ script: [say('And the mobile number on the account?'), say('Thanks. How can I help?')] });
    await hear(live, `my account number is ${spell(ACCOUNT)}`);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.port.said.at(-1), 'I heard 4 0 2 8 1 7 3 5. Is that right?');
    assert.equal(h.llm.calls.length, 0, 'the model is not asked while the caller confirms');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, ASK_MOBILE);
    assert.equal(live.port.said.at(-1), 'And the mobile number on the account?');
    await hear(live, `it is ${spell(MOBILE)}`);
    assert.equal(live.conversation.ctx.state, 'confirming_mobile');
    assert.equal(live.port.said.at(-1), 'I heard a number ending in 0 1 1 1. Is that right?', 'only the last four digits are read back');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'identified');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, MATCH);

    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.customerId, ELENA.id);
    assert.equal(call?.state, 'identified');
    assert.deepEqual(
      call?.events.map((event) => event.kind),
      ['call_started', 'identity_step', 'identity_step', 'identity_step', 'identity_step', 'identified', 'identity_checked'],
    );
    assert.deepEqual(
      call?.events.filter((event) => event.kind === 'identity_step').map((event) => event.detail.step),
      ['account_confirming', 'account_confirmed', 'mobile_confirming', 'mobile_confirmed'],
    );
  });

  test('the model never sees the account number, the mobile number, the number on file or an id, and nothing stores or logs them', async () => {
    const { h, live } = await started({ script: [say('And the mobile number on the account?'), say('Thanks.')] });
    await sayDetails(live, ACCOUNT, MOBILE);
    const seen = h.llm.seen.toLowerCase();
    for (const secret of [ACCOUNT, MOBILE, ELENA.phone, ELENA.id, '4155550111', spell(ACCOUNT), spell(MOBILE), 'four zero two eight', 'four one five five']) {
      assert.ok(!seen.includes(secret), `the model saw ${secret}`);
    }
    assert.ok(seen.includes('ends in 11'), 'only the last two digits, and only after the details match');
    const everywhere = [JSON.stringify((await h.store.getCall(live.callId))), h.logs.join('\n'), live.port.spoken].join('\n');
    for (const secret of [ACCOUNT, MOBILE, ELENA.phone]) assert.ok(!everywhere.includes(secret), `${secret} leaked`);
  });

  test('digits said in parts add up, for the account number and for the mobile number, and use no attempt', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    const calls = () => h.llm.calls.length;
    await hear(live, 'four zero two eight');
    assert.equal(live.port.said.at(-1), 'I heard 4 digits. Please say the whole number again.');
    assert.equal(calls(), 0, 'a partial reading does not reach the model');
    await hear(live, 'one seven three five');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    await hear(live, 'four one five five five five');
    assert.equal(live.port.said.at(-1), 'I heard 6 digits. Please say the whole number again.');
    await hear(live, 'zero one one one');
    assert.equal(live.conversation.ctx.state, 'confirming_mobile');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'identified');
    assert.equal(live.conversation.ctx.mismatches, 0);
  });

  test('a mobile number with a country code is read by its last ten digits: 10, 11 and 12 digits all match', async () => {
    for (const spoken of [MOBILE, `one ${spell(MOBILE)}`, `four four ${spell(MOBILE)}`, `plus one, ${MOBILE.split('').join(' ')}`]) {
      const { live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
      await hear(live, spell(ACCOUNT));
      await hear(live, 'yes');
      await hear(live, spoken);
      assert.equal(live.port.said.at(-1), 'I heard a number ending in 0 1 1 1. Is that right?', spoken);
      await hear(live, 'yes');
      assert.equal(live.conversation.ctx.state, 'identified', spoken);
    }
  });

  test('a wrong mobile number does not match, with or without a country code, and so does a number that is too short', async () => {
    const wrong = '4155559999';
    for (const spoken of [wrong, `1${wrong}`, `44${wrong}`]) {
      const { live } = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] });
      await sayDetails(live, ACCOUNT, spoken);
      assert.equal(live.conversation.ctx.state, 'awaiting_account', spoken);
      assert.equal(live.conversation.ctx.mismatches, 1);
    }
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Please say the whole number.')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes');
    await hear(live, spell(MOBILE.slice(1)));
    assert.equal(live.port.said.at(-1), 'I heard 9 digits. Please say the whole number again.');
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    assert.equal(h.llm.calls.length, 1);
  });

  test('a reading that is longer than the number needs counts as a full reading of its last digits, not as a request to say it again', async () => {
    const { live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, '1 2 3 4 5 6 7 8 9');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, '23456789');
    assert.equal(live.port.said.at(-1), 'I heard 2 3 4 5 6 7 8 9. Is that right?');
    assert.equal(live.conversation.ctx.mismatches, 0);
  });

  test('a caller who stumbles and then says the whole number again gets the tail they said last, for the account, the mobile and the code', async () => {
    const account = await started({ script: [say('And the mobile number?')] });
    await hear(account.live, 'four zero two eight');
    await hear(account.live, spell(ACCOUNT));
    assert.equal(account.live.conversation.ctx.pendingAccount, ACCOUNT);

    const mobile = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(mobile.live, spell(ACCOUNT));
    await hear(mobile.live, 'yes');
    await hear(mobile.live, 'four one five five five six');
    await hear(mobile.live, spell(MOBILE));
    await hear(mobile.live, 'yes');
    assert.equal(mobile.live.conversation.ctx.customer?.id, ELENA.id, 'six stale digits and the whole number: the last ten are the number');

    const long = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await sayDetails(long.live, ACCOUNT, `123456${MOBILE}`);
    assert.equal(long.live.conversation.ctx.customer?.id, ELENA.id, 'sixteen digits are read as their last fifteen, and the last ten compared');

    const code = await awaitingCode({}, [say('Thank you.')]);
    await hear(code.live, 'four eight');
    await hear(code.live, spell(CODE));
    assert.equal(code.live.conversation.ctx.state, 'verified');
  });

  test('an unknown account and a wrong mobile number give the same neutral outcome and leave the same trace', async () => {
    const trace = async (call: { h: Harness; live: Live }) => (await call.h.store.getCall(call.live.callId))?.events.map((event) => [event.kind, event.detail]);
    // On Postgres both calls share one database, so the first trace is read before the second harness empties it.
    const unknownAccount = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] });
    await sayDetails(unknownAccount.live, '99999999', MOBILE);
    const unknownTrace = await trace(unknownAccount);
    const wrongMobile = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] });
    await sayDetails(wrongMobile.live, ACCOUNT, '4155559999');
    const wrongTrace = await trace(wrongMobile);

    const note = (call: { h: Harness }) => call.h.llm.calls.at(-1)?.messages.at(-1)?.text;
    assert.equal(note(unknownAccount), MISMATCH(2));
    assert.equal(note(wrongMobile), MISMATCH(2));
    assert.deepEqual(unknownAccount.h.llm.calls.at(-1)?.messages, wrongMobile.h.llm.calls.at(-1)?.messages);
    for (const call of [unknownAccount, wrongMobile]) {
      assert.equal(call.live.conversation.ctx.state, 'awaiting_account');
      assert.equal(call.live.conversation.ctx.customer, null);
    }
    assert.deepEqual(unknownTrace, wrongTrace);
    assert.deepEqual(unknownAccount.live.port.said.slice(-1), wrongMobile.live.port.said.slice(-1));
  });

  test('the third mismatch in a call, whichever detail was wrong, locks the call, flags it and transfers to support', async () => {
    const { h, live } = await started({ script: Array.from({ length: 5 }, () => say('Okay.')) });
    await sayDetails(live, '99999999', MOBILE);
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, MISMATCH(2));
    await sayDetails(live, ACCOUNT, '4155559999');
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, MISMATCH(1));
    const asked = h.llm.calls.length;
    await sayDetails(live, ACCOUNT, '4155558888');

    assert.equal(h.llm.calls.length, asked + 1, 'the model heard about the account number only, then nothing after the lock');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.match(live.port.spoken, /too many tries/);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.transferred, true);
    assert.equal(call?.endReason, 'transferred');
    assert.equal(call?.state, 'locked');
    assert.match(call?.flaggedReason ?? '', /do not match/);
    assert.deepEqual(call?.events.filter((event) => event.kind === 'identity_checked').map((event) => event.detail), [
      { result: 'mismatch', attempt: 1 },
      { result: 'mismatch', attempt: 2 },
      { result: 'mismatch', attempt: 3 },
    ]);
    assert.equal(live.conversation.ctx.customer, null);
  });

  test('when support does not pick up after a lock, the caller hears goodbye and the call ends flagged', async () => {
    const port = new FakePort();
    port.transferResult = false;
    const { h, live } = await started({ script: Array.from({ length: 5 }, () => say('Okay.')) }, { port });
    for (let i = 0; i < 3; i++) await sayDetails(live, '99999999', MOBILE);
    assert.match(port.spoken, /could not reach the support line/);
    assert.equal(port.hungUp, true);
    assert.match((await h.store.getCall(live.callId))?.flaggedReason ?? '', /do not match/);
  });

  test('the lookup limit of a caller number stops the check before it compares anything, even for a right pair', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] }, { callerPhone: '+14155559999' });
    for (let i = 0; i < 10; i++) await h.services.limits.recordLookupFailure('+14155559999');
    await sayDetails(live, ACCOUNT, MOBILE);
    assert.equal(live.conversation.ctx.customer, null, 'a right pair is not accepted after ten misses');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    const call = (await h.store.getCall(live.callId));
    assert.match(call?.flaggedReason ?? '', /unmatched lookups/);
    assert.ok(call?.events.some((event) => event.kind === 'identity_blocked'));
    assert.equal(call?.events.some((event) => event.kind === 'identity_checked'), false);

    h.clock.advance(3_600_000);
    const later = await startConversation(h, { callerPhone: '+14155559999' });
    h.llm.script = [say('And the mobile number?'), say('Thanks.')];
    await sayDetails(later, ACCOUNT, MOBILE);
    assert.equal(later.conversation.ctx.customer?.id, ELENA.id, 'the hour has passed');
  });

  test('calls with no caller number share one lookup count', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] }, { callerPhone: null });
    for (let i = 0; i < 10; i++) await h.services.limits.recordLookupFailure(null);
    await sayDetails(live, ACCOUNT, MOBILE);
    assert.equal(live.conversation.ctx.customer, null);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
  });

  test('a mismatch counts as a lookup failure for the caller number, across calls', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] }, { callerPhone: '+14155559999' });
    for (let i = 0; i < 9; i++) await h.services.limits.recordLookupFailure('+14155559999');
    assert.equal((await h.services.limits.lookupAllowed('+14155559999')), true);
    await sayDetails(live, ACCOUNT, '4155559999');
    assert.equal((await h.services.limits.lookupAllowed('+14155559999')), false, 'the tenth failure closes the door for the hour');
    assert.equal((await h.services.limits.lookupAllowed('+14155558888')), true, 'another number is not affected');
  });

  test('the model cannot send a code or a link before the details match, and its attempt changes nothing', async () => {
    const { h, live } = await started({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }]), say('I need your details first.')] });
    await hear(live, 'text me a code please');
    const results = h.llm.calls.at(-1)?.messages.at(-1)?.toolResults ?? [];
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.isError, true);
      assert.match(result.content, /not identified yet/);
    }
    assert.equal(h.messenger.sent.length, 0);
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
  });

  test('a corrected transcript of the account number replaces it and is read back again', async () => {
    const { live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, spell('40281736'));
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    await hear(live, spell(ACCOUNT), true);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.port.said.at(-1), 'I heard 4 0 2 8 1 7 3 5. Is that right?');
    await hear(live, 'yes');
    await hear(live, spell(MOBILE));
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id, 'the corrected account number was the one compared');
  });

  test('a corrected transcript of a partial mobile reading replaces it', async () => {
    const { live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes');
    await hear(live, 'four one five five five six');
    await hear(live, 'four one five five five five', true);
    await hear(live, 'zero one one one');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
  });

  test('a corrected transcript of a mobile number that was already compared is not compared again', async () => {
    const { live } = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] });
    await sayDetails(live, ACCOUNT, '4155559999');
    assert.equal(live.conversation.ctx.mismatches, 1);
    await hear(live, spell(MOBILE), true);
    assert.equal(live.conversation.ctx.mismatches, 1, 'no second mismatch');
    assert.equal(live.conversation.ctx.customer, null, 'and no match from a corrected transcript');
    assert.equal(live.port.said.at(-1), 'Those details do not match.', 'nothing new was said');
  });

  test('speech with a number word that is not a reading goes to the model while an account number is awaited', async () => {
    const { h, live } = await started({ script: [say('Of course, take your time.')] });
    await hear(live, 'one moment please');
    assert.match(h.llm.calls.at(-1)?.messages.at(-1)?.text ?? '', /one moment please/);
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
  });

  test('three unusable readings in a row get one calm line, the count starts again, and the caller is never locked for it', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, 'four zero two');
    await hear(live, 'eight one');
    assert.equal(live.port.said.at(-1), 'I heard 5 digits. I need 8. Please say the rest.');
    await hear(live, 'seven');
    assert.equal(live.port.said.at(-1), 'I am having trouble hearing the number. Please say it slowly, a few digits at a time.');
    await hear(live, 'three');
    assert.equal(live.port.said.at(-1), 'I heard 7 digits. I need 8. Please say the rest.', 'the counter started again, and the digits so far were kept');
    await hear(live, 'five');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT);
    assert.equal(h.llm.calls.length, 0, 'the model heard nothing of this');
  });

  test('every spoken count line holds counts only, and the log and the timeline say how far the capture is without any digit', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes');
    await hear(live, 'four one five five five five');
    await hear(live, 'zero');
    const lines = h.logs.filter((line) => line.startsWith('capture ') && !line.includes(' shape: '));
    assert.deepEqual(lines, ['capture account: heard 8 digits, have 8/8', 'capture mobile: heard 6 digits, have 6/10', 'capture mobile: heard 1 digits, have 7/10']);
    const steps = (await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'identity_step').map((event) => event.detail);
    assert.deepEqual(steps, [{ step: 'account_confirming' }, { step: 'account_confirmed' }, { step: 'mobile_partial', have: 6, need: 10 }, { step: 'mobile_partial', have: 7, need: 10 }]);
    const everywhere = [h.logs.join('\n'), JSON.stringify((await h.store.getCall(live.callId))), live.port.spoken].join('\n');
    for (const secret of [ACCOUNT, '415555', '4155550111', ELENA.phone]) assert.ok(!everywhere.includes(secret), secret);
  });

  test('a call that has used up 12 capture rounds goes to support with the call flagged capture_failed', async () => {
    const { h, live } = await started({ script: [] });
    await hear(live, 'one two three');
    for (let round = 2; round <= 12; round++) await hear(live, 'four five six', true);
    assert.equal(live.conversation.done, false, 'twelve rounds are allowed');
    await hear(live, 'four five six', true);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.flaggedReason, 'capture_failed');
    assert.equal(call?.transferred, true);
    assert.ok(call?.events.some((event) => event.kind === 'identity_step' && event.detail.step === 'capture_failed' && event.detail.rounds === 12));
    assert.equal(h.llm.calls.length, 0);
  });
});

describe('the code flow', () => {
  test('verifies a spoken code, then sends the bill link, and the model never sees a digit of the code', async () => {
    const { h, live } = await awaitingCode({}, [useTools('', ['send_link', { kind: 'bill' }]), say('The bill link is on its way to your phone.')]);
    await hear(live, spell(CODE));
    assert.equal(live.conversation.ctx.state, 'verified');
    assert.equal(live.port.said.at(-1), 'The bill link is on its way to your phone.');

    const link = h.messenger.sent.at(-1);
    assert.equal(link?.template, 'account_link');
    assert.equal(link?.to, ELENA.phone);

    const shown = h.llm.seen;
    assert.ok(!shown.includes(CODE), 'digits');
    assert.ok(!shown.includes(spell(CODE)), 'words');
    assert.ok(!shown.toLowerCase().includes('four eight'), 'words in part');
    assert.equal(h.llm.calls.at(-2)?.messages.at(-1)?.text, 'Code check: the code was correct.');

    const call = (await h.store.getCall(live.callId));
    assert.ok(!JSON.stringify(call).includes(CODE));
    assert.ok(!h.logs.join('\n').includes(CODE));
    assert.ok(!live.port.spoken.includes(CODE));
    assert.deepEqual(
      call?.events.map((event) => event.kind).filter((kind) => kind !== 'tool'),
      ['call_started', 'identified', 'code_sent', 'code_checked', 'link_sent'],
    );
    assert.equal(call?.state, 'verified');
  });

  test('reads digits written as numbers and zero said as oh', async () => {
    for (const speech of ['4 8 2 9 1 5', 'four eight two nine one five.', '482915']) {
      const { h, live } = await awaitingCode({}, [say('Thank you.')]);
      await hear(live, speech);
      assert.equal(live.conversation.ctx.state, 'verified', speech);
      assert.ok(h.llm.calls.length > 0);
    }
    const { live } = await awaitingCode({ randomInt: () => 40291 }, [say('Thank you.')]);
    await hear(live, 'oh four oh two nine one');
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('a wrong code is checked by the server, the model is told only how many attempts are left, and the third wrong code goes to support', async () => {
    const { h, live } = await awaitingCode({}, [say('That did not match. Please try again.'), say('That did not match either.')]);
    await hear(live, 'one one one one one one');
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, 'Code check: the code was wrong, 2 attempts left.');
    await hear(live, '2 2 2 2 2 2');
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, 'Code check: the code was wrong, 1 attempt left.');
    const calls = h.llm.calls.length;
    await hear(live, 'three three three three three three');

    assert.equal(h.llm.calls.length, calls, 'the model is not asked after the lockout');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.match(live.port.spoken, /too many tries/);
    assert.equal(live.conversation.done, true);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.transferred, true);
    assert.equal(call?.endReason, 'transferred');
    assert.match(call?.flaggedReason ?? '', /wrong verification codes/);
    assert.deepEqual(call?.events.filter((event) => event.kind === 'code_checked').map((event) => event.detail), [{ result: 'wrong', attemptsLeft: 2 }, { result: 'wrong', attemptsLeft: 1 }, { result: 'locked' }]);

    for (const guess of ['111111', '222222', '333333', 'one one one', 'three three']) {
      assert.ok(!h.llm.seen.includes(guess), guess);
      assert.ok(!JSON.stringify(call).includes(guess), guess);
      assert.ok(!h.logs.join('\n').includes(guess), guess);
    }
  });

  test('if support cannot be reached after a lockout, the caller hears goodbye and the call ends', async () => {
    const port = new FakePort();
    port.transferResult = false;
    const h = await createHarness({ randomInt: () => 482915, script: [useTools('', ['send_verification_code']), say('I texted a code.'), say('Try again.'), say('Try again.')] });
    const live = await startConversation(h, { port });
    identified(live);
    await hear(live, 'my bill');
    for (const digits of ['111111', '222222', '333333']) await hear(live, digits);
    assert.match(port.spoken, /could not reach the support line/);
    assert.equal(port.hungUp, true);
    assert.equal((await h.store.getCall(live.callId))?.transferred, false);
    assert.match((await h.store.getCall(live.callId))?.flaggedReason ?? '', /wrong verification codes/);
  });

  test('digits spoken in two parts are joined, and a partial reading does not use an attempt', async () => {
    const { h, live } = await awaitingCode({}, [say('Thank you.')]);
    const calls = h.llm.calls.length;
    await hear(live, 'four eight two');
    assert.equal(live.port.said.at(-1), 'I heard 3 digits. Please say the whole code again.');
    assert.equal((await h.store.latestCode(live.callId))?.attempts, 0);
    assert.equal(h.llm.calls.length, calls, 'a partial reading is not sent to the model');
    await hear(live, 'nine one five');
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('a reading longer than the code keeps its last six digits, so saying it again from the start works', async () => {
    const { h, live } = await awaitingCode({}, [say('Thank you.')]);
    await hear(live, 'seven four eight two nine one five');
    assert.equal(live.conversation.ctx.state, 'verified');
    assert.equal((await h.store.latestCode(live.callId))?.attempts, 0);
  });

  test('unusable code readings get the same calm line after three in a row, and the digits so far are kept', async () => {
    const { live } = await awaitingCode({}, [say('Thank you.')]);
    await hear(live, 'four eight two');
    await hear(live, 'nine');
    await hear(live, 'one');
    assert.equal(live.port.said.at(-1), 'I am having trouble hearing the number. Please say it slowly, a few digits at a time.');
    await hear(live, 'five');
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('speech without digits goes to the model, which can send a new code', async () => {
    const { h, live } = await awaitingCode({}, [useTools('', ['send_verification_code']), say('I sent a new code.')]);
    await hear(live, 'I did not get a text, can you send it again?');
    assert.match(h.llm.calls.at(-2)?.messages.at(-1)?.text ?? '', /did not get a text/);
    assert.deepEqual(h.messenger.uniqueKeys, [`mcm-${live.callId}-code-1`, `mcm-${live.callId}-code-2`]);
  });

  test('an expired code is reported, the state goes back, and a new code can be sent', async () => {
    const { h, live } = await awaitingCode({}, [say('That code has expired. Shall I send a new one?')]);
    h.clock.advance(5 * 60_000);
    await hear(live, spell(CODE));
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text, 'Code check: the code has expired. A new code can be sent.');
    assert.equal(live.conversation.ctx.state, 'identified');
    assert.equal((await h.store.getCall(live.callId))?.state, 'identified');
  });

  test('the bill link asked for before verification is refused, and the model is told why', async () => {
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_link', { kind: 'bill' }]), say('I need to verify you first.')] });
    await hear(live, 'text me my bill link');
    assert.equal(h.messenger.sent.length, 0);
    const result = h.llm.calls.at(-1)?.messages.at(-1)?.toolResults[0];
    assert.equal(result?.isError, true);
    assert.match(result?.content ?? '', /needs a verified caller/);
  });

  test('wrong readings across a resend still end in a lockout and a transfer', async () => {
    const { h, live } = await awaitingCode({}, [say('That did not match.'), say('That did not match.'), useTools('', ['send_verification_code']), say('I sent a new code.')]);
    await hear(live, 'one one one one one one');
    await hear(live, 'two two two two two two');
    await hear(live, 'please send it again');
    assert.equal(h.messenger.uniqueKeys.length, 2);
    await hear(live, 'three three three three three three');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.match((await h.store.getCall(live.callId))?.flaggedReason ?? '', /wrong verification codes/);
  });

  test('a corrected transcript of a reading that was already checked is not checked again', async () => {
    const { h, live } = await awaitingCode({}, [say('That did not match.'), say('Thank you.')]);
    await hear(live, 'one one one one one one');
    assert.equal((await h.store.callAttempts(live.callId)), 1);
    await hear(live, spell(CODE), true);
    assert.equal((await h.store.callAttempts(live.callId)), 1, 'no second attempt was spent');
    assert.equal(live.conversation.ctx.state, 'awaiting_code', 'the corrected words were not accepted either');
    assert.equal(live.port.said.at(-1), 'That did not match.', 'nothing new was said');
    await hear(live, spell(CODE));
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('a corrected transcript of a partial reading replaces it', async () => {
    const { live } = await awaitingCode({}, [say('Thank you.')]);
    await hear(live, 'four eight six');
    await hear(live, 'four eight two', true);
    await hear(live, 'nine one five');
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('speech with a number word that is not a code reading goes to the model', async () => {
    const { h, live } = await awaitingCode({}, [say('Of course, take your time.'), say('That is not something I can do here.')]);
    await hear(live, 'one moment please');
    assert.match(h.llm.calls.at(-1)?.messages.at(-1)?.text ?? '', /one moment please/);
    await hear(live, 'zero for an operator');
    assert.match(h.llm.calls.at(-1)?.messages.at(-1)?.text ?? '', /zero for an operator/);
    assert.equal((await h.store.callAttempts(live.callId)), 0);
    assert.equal(live.conversation.ctx.state, 'awaiting_code');
  });
});

describe('model trouble', () => {
  test('an outage of the model ends in an apology and a transfer to support', async () => {
    const { h, live } = await started({ script: [new LLMError('server', 'The language model had a server error (503).')] });
    await hear(live, 'hello');
    assert.match(live.port.spoken, /having trouble on my side/);
    assert.match(live.port.said.at(-1) ?? '', /put you through to our support line/);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.transferred, true);
    assert.ok(call?.events.some((event) => event.kind === 'llm_error' && event.detail.kind === 'server'));
    assert.match(h.logs.join('\n'), /server/);
  });

  test('when support does not pick up either, the caller is told to call back and the call ends', async () => {
    const port = new FakePort();
    port.transferResult = false;
    const { live } = await started({ script: [new LLMError('timeout', 'slow')] }, { port });
    await hear(live, 'hello');
    assert.match(port.spoken, /call back in a few minutes/);
    assert.equal(port.hungUp, true);
    assert.equal(live.conversation.done, true);
  });

  test('a model that keeps asking for tools is stopped after six rounds', async () => {
    const { h, live } = await identifiedCall({ script: Array.from({ length: 10 }, () => useTools('', ['send_link', { kind: 'outage_status' }])) });
    await hear(live, 'hello');
    assert.equal(h.llm.calls.length, 6);
    assert.match(live.port.said.at(-1) ?? '', /got stuck/);
  });

  test('an empty answer is asked for once more, and the caller hears the second answer', async () => {
    const { h, live } = await started({ script: [say(''), say('Sorry, here is the answer.')] });
    await hear(live, 'hello');
    assert.equal(h.llm.calls.length, 2);
    assert.match(h.llm.calls[1]?.messages.at(-1)?.text ?? '', /The caller is waiting/);
    assert.equal(live.port.said.at(-1), 'Sorry, here is the answer.');
    assert.ok((await h.store.getCall(live.callId))?.events.some((event) => event.kind === 'empty_answer'));
  });

  test('two empty answers in a row end in a spoken line, never silence, and no empty message is kept in the history', async () => {
    const { h, live } = await started({ script: [say(''), say('')] });
    await hear(live, 'hello');
    assert.equal(h.llm.calls.length, 2);
    assert.match(live.port.said.at(-1) ?? '', /did not catch that/);
    assert.ok(live.conversation.messages.every((message) => message.text !== '' || message.toolCalls.length > 0 || message.toolResults.length > 0));
  });

  test('an empty answer after a tool result is handled the same way', async () => {
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_link', { kind: 'outage_status' }]), say(''), say('The link is on its way.')] });
    await hear(live, 'is there an outage');
    assert.equal(h.llm.calls.length, 3);
    assert.equal(live.port.said.at(-1), 'The link is on its way.');
    const shown = h.llm.calls[2]?.messages ?? [];
    assert.equal(shown.at(-2)?.toolResults.length, 1, 'the tool result is kept');
    assert.match(shown.at(-1)?.text ?? '', /The caller is waiting/);
  });

  test('a slow model gets one filler phrase, and a quick one none', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { live } = await started({ script: [() => gate.promise] });
    live.conversation.hear('hello');
    await tick();
    assert.equal(live.timers.count(2500), 1);
    live.timers.fire(2500);
    await tick();
    assert.deepEqual(live.port.said.filter((text) => text === 'One moment.'), ['One moment.']);
    gate.resolve(say('Hi there.'));
    await live.conversation.idle();
    assert.equal(live.port.said.at(-1), 'Hi there.');

    const timers = new FakeTimers();
    const second = await started({ script: [say('Hi.')] }, { timers });
    await hear(second.live, 'hello');
    assert.equal(timers.count(2500), 0, 'the filler timer was cleared');
    assert.ok(!second.live.port.said.includes('One moment.'));
  });
});

describe('call limits', () => {
  test('a call over the turn cap ends politely without asking the model again', async () => {
    const { h, live } = await started({ env: { MAX_TURNS: '4' }, script: Array.from({ length: 4 }, () => say('Okay.')) });
    for (let i = 0; i < 4; i++) await hear(live, `question ${i + 1}`);
    assert.equal(live.conversation.done, false);
    await hear(live, 'one more question');
    assert.equal(h.llm.calls.length, 4);
    assert.match(live.port.said.at(-1) ?? '', /talked for a long time.*Goodbye\.$/);
    assert.equal(live.port.hungUp, true);
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'turn_limit');
  });

  test('a call over the time cap ends politely at the next thing the caller says', async () => {
    const { h, live } = await started({ env: { MAX_CALL_SECONDS: '60' }, script: [say('Okay.')] });
    h.clock.advance(59_000);
    await hear(live, 'first question');
    assert.equal(live.conversation.done, false);
    h.clock.advance(1_000);
    await hear(live, 'second question');
    assert.equal(h.llm.calls.length, 1);
    assert.match(live.port.said.at(-1) ?? '', /time limit.*Goodbye\.$/);
    assert.equal(live.port.hungUp, true);
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'time_limit');
  });

  test('the time cap also applies while a code is awaited, and the digits are not checked', async () => {
    const { h, live } = await awaitingCode({ env: { MAX_CALL_SECONDS: '60' } });
    h.clock.advance(61_000);
    await hear(live, spell(CODE));
    assert.equal((await h.services.verification.isVerified(live.callId, ELENA.id)), false);
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'time_limit');
  });

  test('the time cap applies while the account number is awaited, and nothing is compared', async () => {
    const { h, live } = await started({ env: { MAX_CALL_SECONDS: '60' } });
    h.clock.advance(61_000);
    await hear(live, spell(ACCOUNT));
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'time_limit');
  });
});

describe('tools that end or move the call', () => {
  test('end_call says the model words, hangs up and records the end once', async () => {
    const { h, live } = await started({ script: [useTools('Goodbye, take care.', ['end_call'])] });
    await hear(live, 'that is all');
    assert.deepEqual(live.port.said.slice(-1), ['Goodbye, take care.']);
    assert.equal(live.port.hungUp, true);
    await live.conversation.end('caller_hangup');
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.endReason, 'agent_hung_up');
    assert.equal(call?.events.filter((event) => event.kind === 'ended').length, 1);
    live.conversation.hear('hello?');
    assert.equal(h.llm.calls.length, 1, 'a finished call takes no more turns');
  });

  test('a caller who asks for a person is transferred, with the reason in the timeline', async () => {
    const { h, live } = await started({ script: [useTools('', ['transfer_to_support', { reason: 'caller_requested' }])] });
    await hear(live, 'I want to speak to a person');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.transferred, true);
    assert.ok(call?.events.some((event) => event.kind === 'transferred' && event.detail.reason === 'the caller asked for a person'));
  });

  test('the agent cannot transfer a caller who never asked, however the model words it, and goes on helping', async () => {
    const { h, live } = await identifiedCall({
      script: [useTools('', ['transfer_to_support', { reason: 'caller_requested' }]), say('Let me help with the bill. What is wrong with it?')],
    });
    await hear(live, 'I have concerns about my bill');
    assert.deepEqual(live.port.transfers, []);
    assert.equal(live.conversation.done, false);
    const result = h.llm.calls.at(-1)?.messages.at(-1)?.toolResults[0];
    assert.equal(result?.isError, true);
    assert.match(result?.content ?? '', /Keep helping/);
    assert.equal(live.port.said.at(-1), 'Let me help with the bill. What is wrong with it?');
  });

  test('cannot_help is accepted after the model said it cannot help and three turns, and refused before', async () => {
    const early = await identifiedCall({ script: [say('Can you tell me more?'), useTools('I cannot help with that.', ['transfer_to_support', { reason: 'cannot_help' }]), say('Let me keep trying.')] });
    await hear(early.live, 'my modem blinks red');
    await hear(early.live, 'it still blinks');
    assert.deepEqual(early.live.port.transfers, [], 'only two turns so far');

    const late = await identifiedCall({
      script: [say('Can you tell me more?'), say('Can you restart it?'), useTools('I am sorry, I cannot help with that.', ['transfer_to_support', { reason: 'cannot_help' }])],
    });
    await hear(late.live, 'my modem blinks red');
    await hear(late.live, 'I restarted it');
    await hear(late.live, 'it still blinks');
    assert.deepEqual(late.live.port.transfers, [SUPPORT]);
  });

  test('a transfer that does not connect is reported to the model, and the call goes on', async () => {
    const port = new FakePort();
    port.transferResult = false;
    const { h, live } = await started({ script: [useTools('One moment.', ['transfer_to_support', { reason: 'caller_requested' }]), say('Sorry, I could not transfer you.')] }, { port });
    await hear(live, 'a person please');
    assert.match(h.llm.calls.at(-1)?.messages.at(-1)?.toolResults[0]?.content ?? '', /did not connect/);
    assert.equal(live.conversation.done, false);
    assert.equal((await h.store.getCall(live.callId))?.transferred, false);
  });

  test('the session ending records the reason once, and a lost session is recorded too', async () => {
    const { h, live } = await started();
    await live.conversation.end('caller_hangup');
    await live.conversation.end('agent_unreachable');
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'caller_hangup');
    assert.equal(live.conversation.done, true);
  });
});

describe('what the caller says in between', () => {
  test('a correction replaces the words the model has not answered yet', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { h, live } = await started({ script: [() => gate.promise, say('The outage page is on its way.')] });
    live.conversation.hear('I want to pay my bill');
    await tick();
    live.conversation.hear('I want to check an outage', true);
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 2);
    const second = h.llm.calls[1]?.messages.map((message) => message.text).join(' ') ?? '';
    assert.match(second, /check an outage/);
    assert.ok(!second.includes('pay my bill'));
    assert.equal(live.port.said.at(-1), 'The outage page is on its way.');
  });

  test('a correction after the state changed is added as a note rather than rewriting history', async () => {
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_link', { kind: 'outage_status' }]), say('The link is on its way.'), say('Okay, the outage.')] });
    await hear(live, 'my bill');
    await hear(live, 'my outage', true);
    assert.match(h.llm.calls.at(-1)?.messages.at(-1)?.text ?? '', /transcribed again\. They actually said: my outage/);
    assert.ok(h.llm.calls.at(-1)?.messages.some((message) => message.toolResults.length > 0), 'the tool exchange is kept');
  });

  test('speech with no letters or digits is ignored', async () => {
    const { h, live } = await started();
    await hear(live, ' ... ');
    assert.equal(h.llm.calls.length, 0);
  });

  test('an account number said while the details are awaited is not written to the log or the timeline', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, `my account number is ${spell(ACCOUNT)}`);
    assert.ok(!h.logs.join('\n').includes(ACCOUNT));
    assert.ok(!JSON.stringify((await h.store.getCall(live.callId))).includes(ACCOUNT));
  });
});

describe('hardening', () => {
  test('an unexpected error after the caller hung up ends the call and leaves no unhandled rejection', async () => {
    const rejections: unknown[] = [];
    const listener = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const port = new FakePort();
      const { h, live } = await started({ script: [useTools('', ['send_link', { kind: 'outage_status' }])] }, { port });
      h.services.tools.run = async () => {
        throw new TypeError('the database is locked');
      };
      port.sayFails = true;
      live.conversation.hear('hello');
      await live.conversation.idle();
      await tick();
      await tick();
      assert.deepEqual(rejections, []);
      assert.equal(live.conversation.done, true);
      await live.conversation.idle();
      assert.equal((await h.store.getCall(live.callId))?.endReason, 'call_ended');
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  test('tools that are still waiting do not run after the caller hung up', async () => {
    const gate = Promise.withResolvers<void>();
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }])] });
    h.messenger.gate = gate.promise;
    live.conversation.hear('hello');
    while (h.messenger.sent.length === 0) await tick();
    await live.conversation.end('caller_hangup');
    gate.resolve();
    await live.conversation.idle();
    assert.equal(h.messenger.sent.length, 1, 'only the code text that was already in flight');
    assert.equal(h.messenger.sent[0]?.template, 'verification_code');
  });
});

describe('a turn that arrives while the agent is busy', () => {
  test('is queued, not dropped, and the model sees it after the tool results', async () => {
    const gate = Promise.withResolvers<void>();
    const { h, live } = await identifiedCall({ randomInt: () => 482915, script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }]), say('Sure, I can check that too.')] });
    h.messenger.gate = gate.promise;
    live.conversation.hear('I want my bill');
    while (h.messenger.sent.length === 0) await tick();
    live.conversation.hear('and is there an outage as well?');
    gate.resolve();
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 2);
    const shown = h.llm.calls[1]?.messages ?? [];
    assert.equal(shown.at(-2)?.toolResults.length, 2, 'both tool results come first');
    assert.equal(shown.at(-1)?.text, 'and is there an outage as well?');
    assert.equal(live.port.said.at(-1), 'Sure, I can check that too.');
  });

  test('a second turn that arrives while the model is thinking is answered after the first is dropped as stale', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { h, live } = await started({ script: [() => gate.promise, say('The outage page is on its way.')] });
    live.conversation.hear('I want to pay my bill');
    await tick();
    live.conversation.hear('actually, is there an outage?');
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 2);
    assert.match(h.llm.calls[1]?.messages.map((message) => message.text).join(' ') ?? '', /pay my bill.*is there an outage/s);
    assert.equal(live.port.said.at(-1), 'The outage page is on its way.');
  });
});

describe('slow tools and silence', () => {
  test('a slow text gets a spoken filler, and none when the tool is quick', async () => {
    const gate = Promise.withResolvers<void>();
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }]), say('The code is on its way.')] });
    h.messenger.gate = gate.promise;
    live.conversation.hear('my bill please');
    while (h.messenger.sent.length === 0) await tick();
    assert.equal(live.timers.count(2500), 1);
    live.timers.fire(2500);
    await tick();
    assert.deepEqual(live.port.said.filter((text) => /take care of that/.test(text)), ['One moment while I take care of that.']);
    gate.resolve();
    await live.conversation.idle();
    assert.equal(live.port.said.at(-1), 'The code is on its way.');
    assert.equal(live.timers.count(2500), 0);
  });

  test('a caller who says nothing is asked if they are still there, then the call ends politely', async () => {
    const { h, live } = await started();
    assert.equal(live.timers.count(20_000), 1, 'armed after the greeting');
    live.timers.fire(20_000);
    await tick();
    assert.equal(live.port.said.at(-1), 'Are you still there?');
    assert.equal(live.timers.count(20_000), 1, 'armed again');
    live.timers.fire(20_000);
    await tick();
    assert.match(live.port.said.at(-1) ?? '', /I will end the call now\. Goodbye\.$/);
    assert.equal(live.port.hungUp, true);
    await live.conversation.idle();
    assert.equal((await h.store.getCall(live.callId))?.endReason, 'silence');
    assert.equal(live.timers.pending.size, 0, 'no timer is left');
  });

  test('speech resets the silence count, and the timer is not armed while the agent is busy', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { live } = await started({ script: [say('Okay.'), () => gate.promise, say('Done.')] });
    live.timers.fire(20_000);
    await tick();
    await hear(live, 'yes I am here');
    assert.equal(live.timers.count(20_000), 1, 'armed once the answer was spoken');
    live.conversation.hear('one more thing');
    await tick();
    assert.equal(live.timers.count(20_000), 0, 'not armed while the model is thinking');
    gate.resolve(say('Done.'));
    await live.conversation.idle();
    live.timers.fire(20_000);
    await tick();
    assert.equal(live.port.said.at(-1), 'Are you still there?', 'the count started again after the caller spoke');
    assert.equal(live.port.hungUp, false);
  });

  test('a caller who has to find the code in a text gets twice as long', async () => {
    const { live } = await awaitingCode();
    assert.equal(live.timers.count(40_000), 1);
    assert.equal(live.timers.count(20_000), 0);
  });

  test('the silence time can be set', async () => {
    const { live } = await started({ env: { SILENCE_SECONDS: '7' } });
    assert.equal(live.timers.count(7_000), 1);
  });
});

describe('the log of a call', () => {
  const turnLines = (h: Harness) => h.logs.filter((line) => line.startsWith('turn '));

  test('has one line per model turn with the model time and each tool with its outcome and time', async () => {
    const { h, live } = await identifiedCall({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'bill' }]), say('I need to verify you first.')] });
    await hear(live, 'text me my bill');
    assert.equal(turnLines(h).length, 2);
    assert.match(turnLines(h)[0] ?? '', /^turn 1: model \d+ ms, tools: send_verification_code ok \d+ ms, send_link error \d+ ms$/);
    assert.match(turnLines(h)[1] ?? '', /^turn 2: model \d+ ms$/);
  });

  test('names the error kind of a failed model request and the fallback line that was spoken', async () => {
    const { h, live } = await started({ script: [new LLMError('rate_limit', 'The language model is rate limiting requests (429).')] });
    await hear(live, 'hello');
    assert.match(turnLines(h)[0] ?? '', /^turn 1: model \d+ ms, model failed \(rate_limit\)$/);
    assert.ok(h.logs.includes('fallback line spoken: the language model was unavailable'));
  });

  test('notes an empty answer, the retry and the fallback line in the same line as the turn', async () => {
    const { h, live } = await started({ script: [say(''), say('')] });
    await hear(live, 'hello');
    assert.match(turnLines(h)[0] ?? '', /empty answer, asked again$/);
    assert.match(turnLines(h)[1] ?? '', /empty answer, fallback line spoken$/);
  });

  test('notes the filler for a slow model and for a slow tool, and the silence prompt', async () => {
    const gate = Promise.withResolvers<Completion>();
    const slowModel = await started({ script: [() => gate.promise] });
    slowModel.live.conversation.hear('hello');
    await tick();
    slowModel.live.timers.fire(2500);
    gate.resolve(say('Hi.'));
    await slowModel.live.conversation.idle();
    assert.match(turnLines(slowModel.h)[0] ?? '', /filler spoken, model slow$/);

    const toolGate = Promise.withResolvers<void>();
    const slowTool = await identifiedCall({ script: [useTools('', ['send_verification_code'], ['send_link', { kind: 'outage_status' }]), say('Sent.')] });
    slowTool.h.messenger.gate = toolGate.promise;
    slowTool.live.conversation.hear('my bill');
    while (slowTool.h.messenger.sent.length === 0) await tick();
    slowTool.live.timers.fire(2500);
    toolGate.resolve();
    await slowTool.live.conversation.idle();
    assert.match(turnLines(slowTool.h)[0] ?? '', /filler spoken, tool slow$/);

    slowTool.live.timers.fire(40_000);
    await tick();
    assert.ok(slowTool.h.logs.includes('server line spoken: silence prompt'));
  });

  test('no line of a whole call, from the first digit to the end, holds a long digit run, a phone number or a code', async () => {
    const { h, live } = await started({
      randomInt: () => 482915,
      script: [
        say('And the mobile number on the account?'),
        say('Thanks. What do you need?'),
        useTools('', ['send_verification_code'], ['send_link 482915 +14155550111', { kind: 'bill' }]),
        say('I texted a code.'),
        say('That did not match.'),
        say('Thank you.'),
        new LLMError('timeout', 'The language model did not answer within 8 seconds.'),
      ],
    });
    await hear(live, `my account is ${spell(ACCOUNT)}`);
    await hear(live, 'yes');
    await hear(live, `and the mobile is ${spell(MOBILE)}`);
    await hear(live, 'yes');
    await hear(live, 'my bill please');
    await hear(live, '1 1 1 1 1 1');
    await hear(live, spell(CODE));
    await hear(live, 'is there anything else, call me on 4155550111');
    const lines = h.logs.join('\n');
    assert.ok(lines.includes('turn 1:'));
    assert.ok(!/\d{5,}/.test(lines), lines);
    assert.ok(!/\+?1?4155550\d{3}/.test(lines), 'no phone number');
    for (const secret of [CODE, '111111', ELENA.phone, ACCOUNT, MOBILE, SUPPORT]) assert.ok(!lines.includes(secret), secret);
    assert.match(lines, /send_link error/, 'the odd tool name is reduced to letters');
  });
});

describe('the agent hearing itself', () => {
  const GREETING_ECHO = 'Please tell me your 8 digit account number';

  test('a transcript that repeats the agent is ignored: the model is not asked, and the turn line says so', async () => {
    const { h, live } = await started({ script: [say('Please go ahead.')] });
    live.conversation.hear(GREETING_ECHO);
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 0);
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
    await hear(live, 'I am calling about my bill');
    assert.match(h.logs.find((line) => line.startsWith('turn 1:')) ?? '', /ignored echo$/);
    assert.equal(h.logs.filter((line) => /ignored echo/.test(line)).length, 1, 'once, on the turn line');
  });

  test('an echo does not cancel or restart the request in flight, and is not answered', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { h, live } = await started({ script: [() => gate.promise, say('The second answer must not be needed.')] });
    live.conversation.hear('I am calling about my bill');
    await tick();
    live.conversation.hear(GREETING_ECHO);
    live.conversation.hear('Thanks for calling Brightline Fiber, this is an AI assistant');
    gate.resolve(say('How can I help with the bill?'));
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 1, 'the model was asked once and not again');
    assert.equal(live.port.said.at(-1), 'How can I help with the bill?');
    assert.match(h.logs.find((line) => line.startsWith('turn 1:')) ?? '', /ignored echo x2$/);
  });

  test('a spoken digit reading is never an echo, even when every word was in the agent line', async () => {
    const { live } = await started({ script: [say('Read this back: one two three four five six, please.')] });
    await hear(live, 'hello there');
    const before = live.port.said.length;
    await hear(live, 'one two three four five six please read this back');
    assert.ok(live.port.said.length > before, 'it was taken as a reading and answered');
    assert.equal(live.port.said.at(-1), 'I heard 6 digits. Please say the whole number again.');
  });

  test('speech with fewer than four words, or less than 60 percent of them from the agent, or after 15 seconds, is the caller', async () => {
    const { h, live } = await started({ script: [say('Hi.'), say('Hi.'), say('Hi.')] });
    await hear(live, 'please tell me');
    await hear(live, 'please tell me about the outage near paris');
    h.clock.advance(16_000);
    await hear(live, GREETING_ECHO);
    assert.equal(h.llm.calls.length, 3);
    assert.equal(h.logs.filter((line) => /ignored echo/.test(line)).length, 0);
  });

  test('what the agent says later counts too, for the 15 seconds after it said it', async () => {
    const { h, live } = await started({ script: [say('Your balance is high this month because of the late fee.'), say('Okay.')] });
    await hear(live, 'what is my balance');
    live.conversation.hear('because of the late fee');
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 1);
    h.clock.advance(16_000);
    await hear(live, 'because of the late fee');
    assert.equal(h.llm.calls.length, 2);
  });
});

describe('whether the caller can talk over the agent', () => {
  test('every line is spoken as not interruptible by default, the model replies, the server lines and the fillers', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { live } = await started({ script: [() => gate.promise] });
    live.conversation.hear('hello');
    await tick();
    live.timers.fire(2500);
    await tick();
    gate.resolve(say('Hi there.'));
    await live.conversation.idle();
    await hear(live, 'four zero two');
    assert.ok(live.port.said.length >= 4, live.port.spoken);
    for (const options of live.port.sayOptions) assert.deepEqual(options, { interruptible: false });
  });

  test('with SPEECH_INTERRUPTIBLE on, replies and server lines can be talked over, and fillers still cannot', async () => {
    const gate = Promise.withResolvers<Completion>();
    const { live } = await started({ env: { SPEECH_INTERRUPTIBLE: 'true' }, script: [() => gate.promise] });
    live.conversation.hear('hello');
    await tick();
    live.timers.fire(2500);
    await tick();
    gate.resolve(say('Hi there.'));
    await live.conversation.idle();
    await hear(live, 'four zero two');
    const byText = new Map(live.port.said.map((text, index) => [text, live.port.sayOptions[index]]));
    assert.deepEqual(byText.get('One moment.'), { interruptible: false });
    assert.deepEqual(byText.get('Hi there.'), { interruptible: true });
    assert.deepEqual(byText.get(live.port.said[0] ?? ''), { interruptible: true }, 'the greeting');
    assert.deepEqual(live.port.sayOptions.at(-1), { interruptible: true }, 'a server line');
  });
});

describe('a customer other than Elena', () => {
  test('is matched by their own account number and mobile number', async () => {
    const { live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await sayDetails(live, TOM.accountNumber, TOM.phone.slice(-10));
    assert.equal(live.conversation.ctx.customer?.id, TOM.id);
  });
});

describe('a caller who uses a few of the agent words', () => {
  test('is not taken for an echo: "is there an outage" after a greeting that says "an outage"', async () => {
    const { h, live } = await started({ script: [say('Please tell me your account number.')] });
    await hear(live, 'is there an outage');
    assert.equal(h.llm.calls.length, 1);
    assert.equal(h.logs.filter((line) => /ignored echo/.test(line)).length, 0);
  });
});

describe('readDigits in the voices of real callers', () => {
  /** A ten digit mobile number and a few ways to say it, Indian and US style. */
  const samples: [string, string][] = [
    ['four one five five five five zero one four two', '4155550142'],
    ['4 1 5 5 5 5 0 1 4 2', '4155550142'],
    ['4155550142', '4155550142'],
    ['41555 50142', '4155550142'],
    ['415 555 0142', '4155550142'],
    ['41-55-55-01-42', '4155550142'],
    ['4,1,5,5,5,5,0,1,4,2', '4155550142'],
    ['forty one fifty five fifty five oh one forty two', '4155550142'],
    ['forty one fifty five fifty five oh one forty oh two', '415555014002'],
    ['forty-one fifty-five fifty-five oh one forty-two', '4155550142'],
    ['four one double five double five oh one four two', '4155550142'],
    ['triple five one four two', '555142'],
    ['nine eight seven six five four three two one zero', '9876543210'],
    ['nine eight seven six five four three two one nil', '9876543210'],
    ['ninety eight seventy six fifty four thirty two ten', '9876543210'],
    ['nine eight seven six five four three two one o', '9876543210'],
    ['plus one four one five five five five zero one four two', '14155550142'],
    ['+1 415 555 0142', '14155550142'],
    ['plus 44 20 7946 0123', '442079460123'],
    ['four one five, five five five, zero one one one', '4155550111'],
    ['four one five dot five five five dot zero one one one', '4155550111'],
    ['four-one-five five five five oh one one one', '4155550111'],
    ['(415) 555-0111', '4155550111'],
    ['415.555.0111', '4155550111'],
    ['my number is 415 555 0111 thanks', '4155550111'],
    ['four one five triple five zero one double one', '4155550111'],
    ['forty one fifty five fifty five oh one eleven', '4155550111'],
    ['one four one five five five five zero one one one', '14155550111'],
    ['four one five treble five zero one one one', '4155550111'],
    ['nine hundred and eighty seven', '987'],
    ['one hundred', '1'],
    ['two thousand', '2'],
  ];
  for (const [speech, digits] of samples) {
    test(`reads "${speech}" as ${digits}`, () => {
      assert.equal(readDigits(speech, 15).digits, digits);
    });
  }

  test('spoken tens and teens: a tens word with a unit word is two digits, alone it is the tens digit and a zero, a teen is two digits', () => {
    const cases: [string, string][] = [
      ['eighty four', '84'],
      ['eighty', '80'],
      ['forty eight', '48'],
      ['fourty eight', '48'],
      ['twenty', '20'],
      ['twenty one', '21'],
      ['ninety nine ninety nine', '9999'],
      ['seventy', '70'],
      ['thirty five', '35'],
      ['ten', '10'],
      ['eleven', '11'],
      ['nineteen', '19'],
      ['sixteen', '16'],
    ];
    for (const [speech, digits] of cases) assert.equal(readDigits(speech, 15).digits, digits, speech);
  });

  test('a tens word followed by a zero word keeps the zero as its own digit: eighty oh five is 8005, twenty zero five is 2005', () => {
    assert.equal(readDigits('eighty oh five', 15).digits, '8005');
    assert.equal(readDigits('twenty zero five', 15).digits, '2005');
    assert.equal(readDigits('eighty o five', 15).digits, '8005');
  });

  test('word groups read in pairs: sixty two forty seven is 62 47, and a unit word after a tens word is taken once', () => {
    assert.equal(readDigits('sixty two forty seven', 15).digits, '6247');
    assert.equal(readDigits('forty forty', 15).digits, '4040');
    assert.equal(readDigits('forty four four', 15).digits, '444');
  });

  test('double, triple and treble repeat the next digit, also before a numeral and before a word of a pair', () => {
    const cases: [string, string][] = [
      ['double four', '44'],
      ['double eight', '88'],
      ['triple five', '555'],
      ['treble two', '222'],
      ['double 5', '55'],
      ['double oh seven', '007'],
      ['one double two three', '1223'],
    ];
    for (const [speech, digits] of cases) assert.equal(readDigits(speech, 15).digits, digits, speech);
  });

  test('hundred, thousand, lakh, and and plus mean no digit, and do not split a reading', () => {
    assert.equal(readDigits('one hundred and two', 15).digits, '12');
    assert.equal(readDigits('plus one four one five', 15).digits, '1415');
    assert.equal(readDigits('two lakh', 15).digits, '2');
  });

  test('a sentence around the number is ignored, and an interjection oh before it does not become a zero', () => {
    assert.equal(readDigits('okay so it is sixty two forty seven, thank you', 15).digits, '6247');
    assert.equal(readDigits('oh, six two four seven', 15).digits, '6247');
    assert.equal(readDigits('oh dear', 15).found, false);
  });

  test('digit words count as a reading even when there are only two: "sixty two" is taken as a reading, in pairs, up to a full account number', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, 'sixty two');
    assert.equal(h.llm.calls.length, 0, 'two digit words are a reading, not speech for the model');
    assert.equal(live.port.said.at(-1), 'I heard 2 digits. Please say the whole number again.');
    await hear(live, 'forty seven');
    await hear(live, 'thirty one');
    await hear(live, 'seventy');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, '62473170');
  });

  test('a mobile number said in pairs, tens words and groups goes through the whole flow to a match', async () => {
    const ways = ['forty one fifty five fifty five oh one eleven', 'four one five triple five zero one double one', '415 555 0111', '+1 415 555 0111', 'plus one four one five five five five zero one one one'];
    for (const spoken of ways) {
      const { live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
      await hear(live, spell(ACCOUNT));
      await hear(live, 'yes');
      await hear(live, spoken);
      await hear(live, 'yes');
      assert.equal(live.conversation.ctx.state, 'identified', spoken);
    }
  });

  test('a mobile number said in three groups takes the counts-only prompts and then matches', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes');
    await hear(live, 'four one five');
    assert.equal(live.port.said.at(-1), 'I heard 3 digits. Please say the whole number again.');
    await hear(live, 'triple five');
    assert.equal(live.port.said.at(-1), 'I heard 6 digits. I need 10. Please say the rest.');
    await hear(live, 'zero one double one');
    assert.equal(live.conversation.ctx.state, 'confirming_mobile');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'identified');
    assert.equal(h.llm.calls.length, 2, 'the model only heard the two neutral notes');
  });
});

describe('what the server logs for every user.said', () => {
  const heardLines = (h: Harness) => h.logs.filter((line) => line.startsWith('heard: '));
  const shapeLines = (h: Harness) => h.logs.filter((line) => line.includes(' shape: '));

  test('one line per user.said with the count of words, the correction flag and the state, and never the words', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Okay.')] });
    live.conversation.hear('four zero two one zero zero zero one');
    await live.conversation.idle();
    live.conversation.hear('please say that again for me', true);
    await live.conversation.idle();
    assert.deepEqual(heardLines(h), ['heard: 8 words, correction=false, state=awaiting_account', 'heard: 6 words, correction=true, state=confirming_account']);
    live.conversation.hear(' ... ');
    assert.equal(heardLines(h).at(-1), 'heard: 0 words, correction=false, state=confirming_account', 'noise is logged too');
    for (const line of heardLines(h)) assert.ok(!/four|zero|please|again/.test(line), line);
  });

  test('an echo and a transcript that arrives after the call ended are logged as well', async () => {
    const { h, live } = await started();
    live.conversation.hear('Please tell me your 8 digit account number');
    await live.conversation.end('caller_hangup');
    live.conversation.hear('hello');
    assert.equal(heardLines(h).length, 2);
  });

  test('in a capture state a shape line shows digit words as d, numerals by length and other words as letters, with no digit value', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, 'my account is four zero two one zero zero zero one please crore');
    await hear(live, '4021 0001 and 40,210,001 and 3 triple');
    await hear(live, 'eighty four forty one oh seven');
    assert.deepEqual(shapeLines(h), [
      'capture account shape: my account is d d d d d d d d please crore',
      'confirm account shape: n4 n4 and n2 n3 n3 and n1 triple',
      'confirm account shape: d d d d d d',
    ]);
  });

  test('a shape line is cut at 12 letters per word and 30 words, and drops anything that is not a letter or a digit', async () => {
    const { h, live } = await started();
    await hear(live, `${'supercalifragilistic'} ${Array.from({ length: 40 }, (_, index) => `w${'x'.repeat(index % 3)}`).join(' ')}`);
    const line = shapeLines(h)[0] ?? '';
    assert.ok(line.includes('supercalifra '), line);
    assert.ok(!line.includes('supercalifrag'), line);
    assert.equal(line.split(' shape: ')[1]?.split(' ').length, 30);
    assert.match(line, /^capture account shape: [a-z0-9 ]+$/);
  });

  test('no digit value is ever printed: numerals, digit words, tens words and a code are all counts or letters', async () => {
    const { h, live } = await awaitingCode({}, [say('Thank you.')]);
    const secrets = ['482915', '4021', '0001', '40210001', '4155550111', '415', '555'];
    for (const speech of ['4021 0001', 'forty one fifty five', `${CODE} please`]) {
      h.logs.length = 0;
      live.conversation.hear(speech);
      await live.conversation.idle();
      const lines = h.logs.filter((line) => line.startsWith('heard: ') || line.includes(' shape: ') || line.startsWith('capture '));
      assert.ok(lines.length >= 2, speech);
      for (const line of lines) for (const secret of secrets) assert.ok(!line.includes(secret), `${secret} in ${line}`);
      for (const line of h.logs.filter((entry) => entry.includes(' shape: '))) assert.match(line.split(' shape: ')[1] ?? '', /^([a-z]+|d|n\d+)( ([a-z]+|d|n\d+))*$/);
      if (live.conversation.ctx.state === 'verified') break;
    }
  });

  test('no shape line is written when the server is not listening for digits', async () => {
    const { h, live } = await identifiedCall({ script: [say('Sure.')] });
    await hear(live, 'is the outage fixed yet');
    assert.equal(shapeLines(h).length, 0);
    assert.match(heardLines(h).at(-1) ?? '', /state=identified$/);
  });
});

describe('corrections of digit readings', () => {
  test('a partial reading followed by a correction with the full read: the full read is the reading', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, 'four zero two');
    assert.equal(live.port.said.at(-1), 'I heard 3 digits. Please say the whole number again.');
    await hear(live, spell(ACCOUNT), true);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT, 'not the stale three digits plus the full read as a different number');
    assert.equal(h.llm.calls.length, 0);
    assert.equal(live.port.said.at(-1), 'I heard 4 0 2 8 1 7 3 5. Is that right?');
  });

  test('a partial reading followed by a separate continuation: the two are joined', async () => {
    const { live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, 'four zero two eight');
    await hear(live, 'one seven three five');
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT);
  });

  test('a full account number followed by a correction with the same words: not read twice, not asked twice', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, spell(ACCOUNT));
    const said = live.port.said.length;
    await hear(live, spell(ACCOUNT), true);
    assert.equal(live.port.said.length, said, 'the question is not asked again');
    assert.equal(h.llm.calls.length, 0);
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(h.logs.filter((line) => /ignored|replaced/.test(line)).length, 1);
  });

  test('a full mobile number that did not match, then a correction with the same words: no second comparison, no attempt', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Those details do not match.')] });
    await sayDetails(live, ACCOUNT, '4155559999');
    const said = live.port.said.length;
    await hear(live, spell('4155559999'), true);
    assert.equal(live.conversation.ctx.mismatches, 1);
    assert.equal(live.port.said.length, said);
    assert.equal(h.llm.calls.length, 2);
    assert.equal((await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'identity_checked').length, 1);
  });

  test('a code that was read wrong, then a correction with the same words: no second check, no attempt', async () => {
    const { h, live } = await awaitingCode({}, [say('That did not match.')]);
    await hear(live, 'one one one one one one');
    await hear(live, 'one one one one one one', true);
    assert.equal((await h.store.callAttempts(live.callId)), 1);
    assert.equal((await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'code_checked').length, 1);
  });

  test('a reading that already matched, then a correction: ignored, never shown to the model, the call stays identified', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks. What do you need?')] });
    await sayDetails(live, ACCOUNT, MOBILE);
    assert.equal(live.conversation.ctx.state, 'identified');
    const asked = h.llm.calls.length;
    const said = live.port.said.length;
    await hear(live, spell(MOBILE), true);
    await hear(live, spell('4155559999'), true);
    assert.equal(h.llm.calls.length, asked);
    assert.equal(live.port.said.length, said);
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
    assert.equal(live.conversation.ctx.state, 'identified');
    for (const secret of [MOBILE, '4155559999', spell(MOBILE)]) assert.ok(!h.llm.seen.includes(secret), secret);
  });

  test('a correction that arrives while the model is still answering the yes cancels that request, and the question is asked once', async () => {
    const stuck = Promise.withResolvers<Completion>();
    const { h, live } = await started({ script: [() => stuck.promise, say('And the mobile number?'), say('Thanks.')] });
    await hear(live, spell(ACCOUNT));
    live.conversation.hear('yes');
    await tick();
    assert.equal(h.llm.calls.length, 1, 'the model is working on the first transcript');
    live.conversation.hear('yes.', true);
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 2, 'the first request was cancelled and the question was asked again');
    assert.equal(live.port.said.filter((line) => line === 'And the mobile number?').length, 1);
    await hear(live, spell(MOBILE));
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
    assert.equal(h.llm.calls.at(-1)?.messages.filter((message) => /received/.test(message.text)).length, 1, 'the history holds one note about the account number, not two');
  });

  test('a correction that arrives while the model answers a plain sentence replaces that sentence', async () => {
    const stuck = Promise.withResolvers<Completion>();
    const { h, live } = await started({ script: [() => stuck.promise, say('Sure, the outage page is on its way.')] });
    live.conversation.hear('I want to pay my bill');
    await tick();
    live.conversation.hear('I want to check an outage', true);
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, 2);
    assert.ok(!(h.llm.calls[1]?.messages.map((message) => message.text).join(' ') ?? '').includes('pay my bill'));
  });

  test('a correction of a reading with no digits in it is ignored', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes that is right', true);
    assert.equal(h.llm.calls.length, 0);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT);
  });
});

describe('the greeting that has not finished', () => {
  class SlowPort extends FakePort {
    readonly release = Promise.withResolvers<void>();
    override say(text: string, options?: { interruptible?: boolean }): Promise<void> {
      super.say(text, options);
      return this.release.promise;
    }
  }

  test('the call is waiting for the account number from the moment the greeting is sent, so digits that arrive before it was spoken are captured', async () => {
    const h = await createHarness({ script: [say('And the mobile number?')] });
    const port = new SlowPort();
    const conversation = new Conversation(h.services, { callId: 'call_slow_greeting', sessionId: 's', callerPhone: ELENA.phone, port });
    const starting = conversation.start();
    assert.equal(conversation.ctx.state, 'awaiting_account', 'set before the greeting is spoken');
    conversation.hear(spell(ACCOUNT));
    await tick();
    await tick();
    assert.equal(conversation.ctx.state, 'confirming_account', 'captured while the greeting was still being spoken');
    assert.equal(conversation.ctx.pendingAccount, ACCOUNT);
    port.release.resolve();
    await starting;
    await conversation.idle();
    assert.equal(port.said.at(-1), 'I heard 4 0 2 8 1 7 3 5. Is that right?');
    assert.deepEqual(port.sayOptions.at(0), { interruptible: false });
    await conversation.end('test');
  });
});

describe('the echo filter and a plain request', () => {
  test('a sentence made only of words that the last agent lines hold between them is the caller, not an echo', async () => {
    const { h, live } = await started({
      script: [say('And the mobile number?'), say('Great, your details match. Would you like a status link to see more? I can help with a bill too, please tell me.'), say('Sure, tell me more.')],
    });
    await sayDetails(live, ACCOUNT, MOBILE);
    await hear(live, 'I would like to see my bill please');
    assert.equal(h.logs.filter((line) => /ignored echo/.test(line)).length, 0);
    assert.equal(live.port.said.at(-1), 'Sure, tell me more.');
    assert.equal(h.llm.calls.length, 3);
  });

  test('the caller repeating a whole stretch of the last agent line in order is still an echo', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Great, your details match. Would you like a status link to see more information about it?')] });
    await sayDetails(live, ACCOUNT, MOBILE);
    const asked = h.llm.calls.length;
    live.conversation.hear('your details match would you like a status link to see more');
    await live.conversation.idle();
    assert.equal(h.llm.calls.length, asked);
  });
});

describe('a model that announces an action and calls no tool', () => {
  test('is asked once more, and the tool call that follows is carried out', async () => {
    const { h, live } = await started({ script: [say('Of course. I will transfer you now.'), useTools('', ['transfer_to_support', { reason: 'caller_requested' }])] });
    await hear(live, 'can I speak to a person please');
    assert.equal(h.llm.calls.length, 2);
    assert.match(h.llm.calls[1]?.messages.at(-1)?.text ?? '', /called no tool/);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.match(h.logs.find((line) => line.startsWith('turn 1:')) ?? '', /promised an action without a tool/);
  });

  test('is asked only once for a turn, so a second announcement does not loop', async () => {
    const { h, live } = await started({ script: [say('One moment please.'), say('Hold on a moment.')] });
    await hear(live, 'can I speak to a person please');
    assert.equal(h.llm.calls.length, 2);
    assert.deepEqual(live.port.said.slice(-2), ['One moment please.', 'Hold on a moment.']);
    assert.equal(live.port.transfers.length, 0);
  });

  test('an answer that refuses or only talks is not asked again', async () => {
    const { h, live } = await started({ script: [say('Sorry, I could not transfer you, and I cannot help with that.')] });
    await hear(live, 'can I speak to a person please');
    assert.equal(h.llm.calls.length, 1);
  });
});

describe('a model that asks for a code that was never texted', () => {
  test('is told that nothing was sent, and the code goes out', async () => {
    const { h, live } = await started({
      script: [say('And the mobile number?'), say('Thanks. What do you need?'), say('Please read the code aloud when you receive it.'), useTools('', ['send_verification_code', {}]), say('The code is on its way.')],
    });
    await sayDetails(live, ACCOUNT, MOBILE);
    await hear(live, 'I would like to see my bill please');
    assert.equal(live.conversation.ctx.state, 'awaiting_code');
    assert.equal(h.messenger.sent.length, 1);
    assert.equal(live.port.said.at(-1), 'The code is on its way.');
  });
});

describe('parseAnswer', () => {
  const yes = ['yes', 'Yes.', 'yeah', 'yep', 'yup', 'correct', 'right', 'that is right', "that's right", 'that’s right', 'sure', 'okay', 'ok', 'absolutely', 'exactly', 'haan', 'ji', 'ji haan', 'Yes, that is right, thank you', 'yeah that is correct', 'OK!', 'right right'];
  const no = ['no', 'No.', 'nope', 'nah', 'wrong', 'incorrect', 'not right', 'that is wrong', "that's wrong", 'galat', 'nahi', 'No, that is not it', 'nope, wrong number', 'ji nahi', 'that is not correct', 'it is not right'];
  const unclear = ['', 'hmm', 'what', 'one moment', 'I am not sure', 'yes no', 'no that is right', 'can you repeat that', 'maybe'];

  test('every yes phrase is a yes, whatever the punctuation and the extra words', () => {
    for (const phrase of yes) assert.equal(parseAnswer(phrase), 'yes', phrase);
  });

  test('every no phrase is a no, and "not right" is not taken for a yes', () => {
    for (const phrase of no) assert.equal(parseAnswer(phrase), 'no', phrase);
  });

  test('anything else, and an answer with both a yes and a no, is unclear', () => {
    for (const phrase of unclear) assert.equal(parseAnswer(phrase), 'unclear', phrase);
  });
});

describe('read back and confirm', () => {
  const confirmingAccount = async (extra: Parameters<typeof createHarness>[0] = {}) => {
    const call = await started(extra);
    await hear(call.live, spell(ACCOUNT));
    assert.equal(call.live.conversation.ctx.state, 'confirming_account');
    return call;
  };
  const confirmingMobile = async (extra: Parameters<typeof createHarness>[0] = {}) => {
    const call = await started({ script: [say('And the mobile number?'), say('Those details do not match.'), say('Thanks.'), ...(extra.script ?? [])], ...extra });
    await hear(call.live, spell(ACCOUNT));
    await hear(call.live, 'yes');
    await hear(call.live, spell(MOBILE));
    assert.equal(call.live.conversation.ctx.state, 'confirming_mobile');
    return call;
  };

  test('each yes phrase confirms the account number and moves on to the mobile number', async () => {
    for (const phrase of ['yes', 'Yeah.', 'yep', 'yup', 'correct', 'that is right', "that's right", 'sure', 'okay', 'ok', 'absolutely', 'exactly', 'haan', 'ji', 'ji haan', 'yes it is, thank you']) {
      const { live } = await confirmingAccount({ script: [say('And the mobile number?')] });
      await hear(live, phrase);
      assert.equal(live.conversation.ctx.state, 'awaiting_mobile', phrase);
      assert.equal(live.port.said.at(-1), 'And the mobile number?', phrase);
    }
  });

  test('each no phrase drops the account number, asks again, and is not a mismatch', async () => {
    for (const phrase of ['no', 'No.', 'nope', 'nah', 'wrong', 'incorrect', 'not right', 'that is wrong', "that's wrong", 'galat', 'nahi', 'no, that is not it']) {
      const { h, live } = await confirmingAccount();
      await hear(live, phrase);
      assert.equal(live.conversation.ctx.state, 'awaiting_account', phrase);
      assert.equal(live.conversation.ctx.pendingAccount, null, 'the digits are dropped');
      assert.equal(live.port.said.at(-1), 'Sorry about that. Please say the account number again.', phrase);
      assert.equal(live.conversation.ctx.mismatches, 0, phrase);
      assert.equal(h.llm.calls.length, 0, 'the model is not asked');
    }
  });

  test('a no to the mobile number read back keeps the confirmed account number and asks for the mobile number again', async () => {
    const { h, live } = await confirmingMobile();
    await hear(live, 'no');
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT, 'the account number was confirmed and stays');
    assert.equal(live.port.said.at(-1), 'Sorry about that. Please say the mobile number again.');
    await hear(live, spell(MOBILE));
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
    assert.equal(live.conversation.ctx.mismatches, 0);
    assert.deepEqual((await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'identity_checked').map((event) => event.detail), [{ result: 'match' }]);
  });

  test('a rejected read back is no mismatch, no lookup failure and no attempt: five of them leave the lookup limit and the lock untouched', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    for (let round = 0; round < 3; round++) {
      await hear(live, spell('99999999'));
      await hear(live, 'no');
    }
    await hear(live, spell(ACCOUNT));
    await hear(live, 'yes');
    for (let round = 0; round < 2; round++) {
      await hear(live, spell('4155559999'));
      await hear(live, 'no');
    }
    assert.equal(live.conversation.ctx.mismatches, 0);
    assert.equal((await h.services.limits.lookupAllowed(ELENA.phone)), true);
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    await hear(live, spell(MOBILE));
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
  });

  test('only a real mismatch after two confirmed numbers counts: three of them lock the call, whatever number of rejected reads came between', async () => {
    const mismatch = [say('And the mobile number?'), say('Those details do not match.')];
    const { h, live } = await started({ script: [...mismatch, ...mismatch, ...mismatch] });
    for (let round = 0; round < 2; round++) {
      await hear(live, spell(ACCOUNT));
      await hear(live, 'no');
      await sayDetails(live, ACCOUNT, '4155559999');
    }
    assert.equal(live.conversation.ctx.mismatches, 2);
    assert.equal(live.conversation.done, false);
    await sayDetails(live, ACCOUNT, '4155559999');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.match((await h.store.getCall(live.callId))?.flaggedReason ?? '', /do not match/);
  });

  test('digits in the answer are a new reading, and are read back again', async () => {
    const { h, live } = await confirmingAccount();
    await hear(live, spell('40281736'));
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(live.conversation.ctx.pendingAccount, '40281736');
    assert.equal(live.port.said.at(-1), 'I heard 4 0 2 8 1 7 3 6. Is that right?');
    await hear(live, `no, it is ${spell(ACCOUNT)}`);
    assert.equal(live.conversation.ctx.pendingAccount, ACCOUNT, 'the number said again wins over the word no');
    assert.equal(live.port.said.at(-1), 'I heard 4 0 2 8 1 7 3 5. Is that right?');
    assert.equal(h.llm.calls.length, 0);
    assert.equal(live.conversation.ctx.mismatches, 0);
  });

  test('digits in the answer to the mobile read back are a new mobile reading, with the account number kept', async () => {
    const { live } = await confirmingMobile();
    await hear(live, spell('4155559999'));
    assert.equal(live.conversation.ctx.state, 'confirming_mobile');
    assert.equal(live.port.said.at(-1), 'I heard a number ending in 9 9 9 9. Is that right?');
    await hear(live, spell(MOBILE));
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.customer?.id, ELENA.id);
  });

  test('an unclear answer is asked once more, and a second unclear answer is a no', async () => {
    const { h, live } = await confirmingAccount();
    await hear(live, 'hmm what');
    assert.equal(live.port.said.at(-1), 'Please say yes or no.');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    await hear(live, 'one moment please');
    assert.equal(live.port.said.at(-1), 'Sorry about that. Please say the account number again.');
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
    assert.equal(live.conversation.ctx.mismatches, 0);
    assert.equal(h.llm.calls.length, 0);
  });

  test('an unclear answer followed by a yes confirms, and the next unclear answer starts the count again', async () => {
    const { live } = await confirmingAccount({ script: [say('And the mobile number?'), say('Those details do not match.')] });
    await hear(live, 'um');
    await hear(live, 'yes');
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    await hear(live, spell('4155559999'));
    await hear(live, 'um');
    assert.equal(live.port.said.at(-1), 'Please say yes or no.', 'a fresh read back gets its own first reminder');
  });

  test('the 12 round cap counts confirmations: six reads each rejected use 12 rounds, and the next read goes to support flagged capture_failed', async () => {
    const { h, live } = await started();
    for (let round = 0; round < 6; round++) {
      await hear(live, spell(ACCOUNT));
      await hear(live, 'no');
    }
    assert.equal(live.conversation.done, false, 'twelve rounds are allowed');
    await hear(live, spell(ACCOUNT));
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.flaggedReason, 'capture_failed');
    assert.equal(call?.state, 'locked');
  });

  test('a no on the twelfth round is the last one allowed, and the thirteenth locks the call', async () => {
    const { live } = await started();
    for (let round = 0; round < 5; round++) {
      await hear(live, spell(ACCOUNT));
      await hear(live, 'no');
    }
    await hear(live, spell(ACCOUNT));
    await hear(live, 'no');
    assert.equal(live.conversation.done, false);
    await hear(live, 'four five six');
    assert.deepEqual(live.port.transfers, [SUPPORT]);
  });

  test('the read back is spoken but never logged, stored or shown to the model', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks. How can I help?')] });
    await sayDetails(live, ACCOUNT, MOBILE);
    assert.ok(live.port.said.includes('I heard 4 0 2 8 1 7 3 5. Is that right?'));
    assert.ok(live.port.said.includes('I heard a number ending in 0 1 1 1. Is that right?'));
    const everywhere = [h.logs.join('\n'), JSON.stringify((await h.store.getCall(live.callId))), h.llm.seen, JSON.stringify(live.conversation.messages)].join('\n');
    for (const secret of ['I heard', 'Is that right', '4 0 2 8', '1 7 3 5', '0 1 1 1', ACCOUNT, MOBILE, spell(ACCOUNT), spell(MOBILE)]) {
      assert.ok(!everywhere.includes(secret), `${secret} leaked`);
    }
  });

  test('the model sees only neutral notes: one after the yes to the account number and one after the yes to the mobile number', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await sayDetails(live, ACCOUNT, MOBILE);
    assert.deepEqual(
      h.llm.calls.map((call) => call.messages.at(-1)?.text),
      [ASK_MOBILE, MATCH],
    );
  });

  test('the timeline has the confirmation steps as kinds and counts only', async () => {
    const { h, live } = await started({ script: [say('And the mobile number?'), say('Thanks.')] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'no');
    await sayDetails(live, ACCOUNT, MOBILE);
    await hear(live, 'no');
    const steps = (await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'identity_step').map((event) => event.detail.step);
    assert.deepEqual(steps, ['account_confirming', 'account_rejected', 'account_confirming', 'account_confirmed', 'mobile_confirming', 'mobile_confirmed']);
    const rejected = await confirmingMobile();
    await hear(rejected.live, 'no');
    assert.ok((await rejected.h.store.getCall(rejected.live.callId))?.events.some((event) => event.detail.step === 'mobile_rejected'));
  });

  test('the agent hearing its own read back is not the caller, so it is not read as a new number', async () => {
    const { h, live } = await confirmingAccount();
    const said = live.port.said.length;
    live.conversation.hear('I heard 4 0 2 8 1 7 3 5. Is that right?');
    await live.conversation.idle();
    assert.equal(live.port.said.length, said);
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    assert.equal(h.logs.filter((line) => line.startsWith('capture account: heard')).length, 1);
  });

  test('a correction of a yes or a no changes nothing, and a corrected number is read back again', async () => {
    const { h, live } = await confirmingAccount({ script: [say('And the mobile number?')] });
    await hear(live, 'yes');
    const said = live.port.said.length;
    await hear(live, 'yes.', true);
    await hear(live, 'no', true);
    assert.equal(live.port.said.length, said);
    assert.equal(live.conversation.ctx.state, 'awaiting_mobile');
    assert.equal(h.llm.calls.length, 1);

    const rejected = await confirmingAccount();
    await hear(rejected.live, 'no');
    await hear(rejected.live, 'nope', true);
    assert.equal(rejected.live.port.said.filter((line) => line.startsWith('Sorry about that')).length, 1);
    assert.equal((await rejected.h.store.getCall(rejected.live.callId))?.events.filter((event) => event.detail.step === 'account_rejected').length, 1);

    const mobile = await confirmingMobile();
    await hear(mobile.live, spell('4155559999'), true);
    assert.equal(mobile.live.port.said.at(-1), 'I heard a number ending in 9 9 9 9. Is that right?');
    await hear(mobile.live, spell('4155559999'), true);
    assert.equal(mobile.live.port.said.filter((line) => line.includes('9 9 9 9')).length, 1, 'the same words again are not read back twice');
  });

  test('the silence prompt still works while a number waits for its yes', async () => {
    const { live } = await confirmingAccount();
    live.timers.fire(20_000);
    await live.conversation.idle();
    await tick();
    assert.equal(live.port.said.at(-1), 'Are you still there?');
    assert.equal(live.conversation.ctx.state, 'confirming_account');
    await hear(live, 'no');
    assert.equal(live.conversation.ctx.state, 'awaiting_account');
  });
});

describe('requests for an account number or a password', () => {
  const REFUSAL =
    'I cannot give out an account number or a password on a call. Your account number is on your bill and in your account email. I can connect you to support to reset your password if you like.';
  const GOODBYE = 'I cannot help with that on this call. Goodbye.';
  const NOTE = 'The caller asked for an account number or password, which was declined.';

  test('asksForCredentials: a word for a credential together with a request for it', () => {
    const asks = [
      'give me my account number so I can see my bill',
      'can you tell me my account number',
      'what is my account number',
      "what's my password",
      'read me my PIN',
      'send me my password',
      'I forgot my password',
      "I've forgotten my pin",
      "I don't know my account number",
      'I do not know my username',
      "I can't remember my login",
      'I need to reset my password',
      'can you share my passcode',
      'what is my account no',
      'I forgot my account number, can you remind me',
    ];
    for (const phrase of asks) assert.equal(asksForCredentials(phrase), true, phrase);
    const fine = [
      'my account number is four zero two eight one seven three five',
      'give me a moment, my account number is 40281735',
      'what is the outage near me',
      'I want to see my bill',
      'send me the bill link',
      'please tell me your 8 digit account number',
      'what is my balance',
      'can I reset my router',
      'I have my account number here',
    ];
    for (const phrase of fine) assert.equal(asksForCredentials(phrase), false, phrase);
  });

  const states: [string, () => Promise<{ h: Harness; live: Live }>][] = [
    ['the first question', () => started({ script: [] })],
    ['while the account number is read back', async () => {
      const call = await started({ script: [] });
      await hear(call.live, spell(ACCOUNT));
      return call;
    }],
    ['while the mobile number is awaited', async () => {
      const call = await started({ script: [say('And the mobile number?')] });
      await hear(call.live, spell(ACCOUNT));
      await hear(call.live, 'yes');
      return call;
    }],
    ['after identification', async () => {
      const call = await started({ script: [] });
      identified(call.live);
      await call.live.conversation.idle();
      return call;
    }],
    ['while the code is awaited', () => awaitingCode({}, [])],
  ];

  for (const [name, setup] of states) {
    test(`${name}: the server answers with the fixed line, the state is unchanged and the model is not asked`, async () => {
      const { h, live } = await setup();
      const state = live.conversation.ctx.state;
      const asked = h.llm.calls.length;
      await hear(live, 'Can you give me my account number so I can see my bill');
      assert.equal(live.port.said.at(-1), REFUSAL);
      assert.equal(live.conversation.ctx.state, state);
      assert.equal(h.llm.calls.length, asked);
      assert.equal(live.conversation.done, false);
      const events = (await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'credential_request_refused');
      assert.deepEqual(events?.map((event) => event.detail), [{ count: 1 }]);
      assert.ok(live.conversation.messages.some((message) => message.text === NOTE), 'the model is told with the neutral note');
    });
  }

  test('after verification a request for a password is refused as well, and the bill flow goes on', async () => {
    const { h, live } = await awaitingCode({}, [say('Thank you.'), say('Sure.')]);
    await hear(live, spell(CODE));
    assert.equal(live.conversation.ctx.state, 'verified');
    await hear(live, 'I forgot my password, what is it');
    assert.equal(live.port.said.at(-1), REFUSAL);
    assert.equal(live.conversation.ctx.state, 'verified');
    await hear(live, 'thanks');
    assert.equal(live.port.said.at(-1), 'Sure.');
    assert.ok(h.llm.calls.length >= 3);
  });

  test('a partial code that was read stays while the request is refused', async () => {
    const { live } = await awaitingCode({}, [say('Thank you.')]);
    await hear(live, 'four eight two');
    await hear(live, 'what is my account number');
    assert.equal(live.port.said.at(-1), REFUSAL);
    await hear(live, 'nine one five');
    assert.equal(live.conversation.ctx.state, 'verified');
  });

  test('no line, event or message holds an account number, a password or a pin, and the refusal never reaches the model as words to improvise on', async () => {
    const { h, live } = await identifiedCall({ script: [] });
    await hear(live, 'what is my password');
    const everywhere = [h.logs.join('\n'), JSON.stringify((await h.store.getCall(live.callId))), h.llm.seen].join('\n');
    assert.ok(!everywhere.includes(ACCOUNT));
    assert.equal(h.llm.calls.length, 0);
  });

  test('the fourth request ends the call with the goodbye line, flagged credential_requests', async () => {
    const { h, live } = await identifiedCall({ script: [] });
    for (let request = 1; request <= 3; request++) {
      await hear(live, 'give me my password');
      assert.equal(live.port.said.at(-1), REFUSAL, `request ${request}`);
      assert.equal(live.conversation.done, false);
    }
    await hear(live, 'tell me my account number');
    assert.equal(live.port.said.at(-1), GOODBYE);
    assert.equal(live.conversation.done, true);
    assert.equal(live.port.hungUp, true);
    const call = (await h.store.getCall(live.callId));
    assert.equal(call?.endReason, 'credential_requests');
    assert.equal(call?.flaggedReason, 'credential_requests');
    assert.equal(h.llm.calls.length, 0);
    assert.deepEqual(live.port.transfers, []);
  });

  test('a yes right after the offer of support is shown to the model as the caller asking for support, and the transfer is allowed', async () => {
    const { h, live } = await identifiedCall({ script: [useTools('', ['transfer_to_support', { reason: 'caller_requested' }])] });
    await hear(live, 'I forgot my password');
    await hear(live, 'yes please');
    assert.equal(h.llm.calls.length, 1);
    assert.match(h.llm.calls[0]?.messages.at(-1)?.text ?? '', /Yes, please connect me to support\./);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
  });

  test('the offer is for the next words only: a yes later, or after something else, is a plain yes', async () => {
    const { h, live } = await identifiedCall({ script: [say('Sure, what about it?'), say('Okay.')] });
    await hear(live, 'I forgot my password');
    await hear(live, 'what about my bill');
    await hear(live, 'yes');
    assert.equal(h.llm.calls.at(-1)?.messages.at(-1)?.text.includes('connect me to support'), false);
    assert.deepEqual(live.port.transfers, []);
  });

  test('a no to the offer is an ordinary answer for the model', async () => {
    const { h, live } = await identifiedCall({ script: [say('Okay, I will leave it there.')] });
    await hear(live, 'what is my password');
    await hear(live, 'no thanks');
    assert.match(h.llm.calls[0]?.messages.at(-1)?.text ?? '', /no thanks/);
  });

  test('a yes to the offer while a number is read back is the caller asking for support, not a confirmation', async () => {
    const { h, live } = await started({ script: [useTools('', ['transfer_to_support', { reason: 'caller_requested' }])] });
    await hear(live, spell(ACCOUNT));
    await hear(live, 'what is my password');
    await hear(live, 'yes');
    assert.equal(h.llm.calls.length, 1);
    assert.deepEqual(live.port.transfers, [SUPPORT]);
    assert.notEqual(live.conversation.ctx.state, 'awaiting_mobile');
  });

  test('a corrected transcript of a refused request is not refused again and does not count', async () => {
    const { h, live } = await identifiedCall({ script: [] });
    await hear(live, 'give me my password');
    await hear(live, 'give me my password please', true);
    assert.equal(live.port.said.filter((line) => line === REFUSAL).length, 1);
    assert.equal((await h.store.getCall(live.callId))?.events.filter((event) => event.kind === 'credential_request_refused').length, 1);
  });

  test('the refusal is a server line: the model never has to word it, and the prompt forbids stating or hinting at credentials', () => {
    const prompt = buildPrompt({ businessName: 'Brightline Fiber' });
    assert.match(prompt, /Never state, hint at, spell, confirm or look up an account number, a password, a PIN, a login or the full mobile number on file/);
    assert.match(prompt, /sample bill page asks the caller to sign in with their own account/);
    assert.match(prompt, /reads each number back/);
  });
});
