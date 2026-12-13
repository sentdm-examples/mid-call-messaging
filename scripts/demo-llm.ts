/**
 * An offline stand in for the language model, for the demo. It plays a plain help desk agent from rules: it asks for
 * the account number and the mobile number, reacts to the notes that the server gives it, offers the code for a bill
 * question, calls the tools and talks about the link. It never sees a digit the caller says, because the server checks
 * them and tells it only what the result was.
 *
 * The same history always gives the same answer, so a demo run is repeatable. It is not a model and does not
 * understand speech beyond the keywords below.
 */
import type { Completion, LLM, Message, ToolCall } from '../src/llm';

const say = (text: string): Completion => ({ text, toolCalls: [] });

function useTool(text: string, name: string, args: Record<string, unknown>, index: number): Completion {
  const call: ToolCall = { id: `demo_${index}_${name}`, name, arguments: args, error: null };
  return { text, toolCalls: [call] };
}

const isCallerWords = (message: Message) =>
  message.role === 'user' && message.toolResults.length === 0 && !message.text.startsWith('The call has connected') && !message.text.startsWith('Code check:') && !message.text.startsWith('Identity check:');

type IdentityStep = 'account' | 'mobile' | 'done';

interface Facts {
  /** Where the identity check stands, read from the notes that the server gave the model. */
  identity: IdentityStep;
  verified: boolean;
  codeSent: boolean;
  wantsBill: boolean;
  wantsOutage: boolean;
}

function readFacts(messages: readonly Message[]): Facts {
  const callerLines = messages.filter(isCallerWords).map((message) => message.text);
  const results = messages.flatMap((message) => message.toolResults.map((result) => result.content));
  const notes = messages.filter((message) => message.text.startsWith('Code check:') || message.text.startsWith('Identity check:')).map((message) => message.text);
  let identity: IdentityStep = 'account';
  for (const note of notes) {
    if (note.includes('the account number was received')) identity = 'mobile';
    else if (note.includes('the details match')) identity = 'done';
    else if (note.includes('do not match')) identity = 'account';
  }
  return {
    identity,
    verified: notes.some((text) => text.includes('the code was correct')),
    codeSent: results.some((text) => /code was (texted|sent)/.test(text)),
    wantsBill: callerLines.some((text) => /\b(bill|balance|pay|payment|charge|invoice)/i.test(text)),
    wantsOutage: callerLines.some((text) => /\b(outage|down|offline|internet|connection|no service|slow)/i.test(text)),
  };
}

const lastTwo = (text: string) => /ending in (\d{2})/.exec(text)?.[1];
const spokenEnding = (text: string) => {
  const digits = lastTwo(text);
  return digits ? `the number ending in ${digits}` : 'the number on file';
};

const ASK_ACCOUNT = 'Please tell me your 8 digit account number.';

export class DemoLlm implements LLM {
  /** How many answers were given. The tool call ids use it, so they are unique inside a call. */
  private turn = 0;

  async complete(system: string, messages: readonly Message[]): Promise<Completion> {
    this.turn++;
    const business = /phone assistant for ([^,]+),/.exec(system)?.[1] ?? 'our company';
    const last = messages[messages.length - 1];
    if (!last) return say('How can I help?');
    const facts = readFacts(messages);

    if (last.toolResults.length > 0) return this.afterTool(messages, last);
    if (last.text.startsWith('Identity check:')) return this.afterIdentityCheck(last.text, facts);
    if (last.text.startsWith('Code check:')) return this.afterCodeCheck(last.text);
    return this.afterCaller(last.text, business, facts);
  }

  private afterIdentityCheck(note: string, facts: Facts): Completion {
    if (note.includes('the account number was received')) return say('Thank you. And the mobile number on the account?');
    if (note.includes('the details match')) {
      const outage = /There is an outage in the ([^.]+) area/.exec(note)?.[1];
      if (facts.wantsBill) return useTool('Thank you, I found your account. For your bill I will text a six digit code to the number on file.', 'send_verification_code', {}, this.turn);
      if (facts.wantsOutage) {
        const lead = outage ? `Yes, there is an outage in the ${outage} area.` : 'I do not see an outage in your area right now.';
        return useTool(`${lead} I will text you a link with the latest status.`, 'send_link', { kind: 'outage_status' }, this.turn);
      }
      return say('Thank you, I found your account. Do you need an outage update, or help with your bill?');
    }
    if (note.includes('do not match')) return say(`I am sorry, those details do not match. ${ASK_ACCOUNT}`);
    if (note.includes('mobile number')) return say('I need the whole mobile number with the area code. Please say it one digit at a time.');
    return say(`I need all eight digits. ${ASK_ACCOUNT}`);
  }

  private afterTool(messages: readonly Message[], last: Message): Completion {
    const previous = messages[messages.length - 2];
    const call = previous?.toolCalls[0];
    const result = last.toolResults[0];
    if (!call || !result) return say('Is there anything else I can help with?');

    switch (call.name) {
      case 'send_verification_code':
        if (result.isError) return say('I could not send the code just now. Please try again in a few minutes.');
        return say(`I just texted a six digit code to ${spokenEnding(result.content)}. Please read the digits to me, one at a time.`);
      case 'send_link': {
        if (result.isError && result.content.includes('verified caller')) {
          return useTool('I need to confirm it is you first. I will text a code.', 'send_verification_code', {}, this.turn);
        }
        if (result.isError) return say('I cannot send another text on this call. Please call back later.');
        const where = spokenEnding(result.content);
        const balance = /The balance due is \$(\d+)\.(\d{2})/.exec(result.content);
        if (call.arguments.kind === 'bill') {
          const due = balance && (balance[1] !== '0' || balance[2] !== '00') ? ` Your balance due is ${balance[1]} dollars and ${balance[2]} cents.` : ' You have nothing due right now.';
          return say(`Your bill link is on its way to ${where}.${due} Is there anything else I can help with?`);
        }
        return say(`The outage status link is on its way to ${where}. Is there anything else I can help with?`);
      }
      default:
        return say('Is there anything else I can help with?');
    }
  }

  private afterCodeCheck(note: string): Completion {
    if (note.includes('the code was correct')) return useTool('Thank you, that code is correct. I will text you the bill link now.', 'send_link', { kind: 'bill' }, this.turn);
    if (note.includes('the code was wrong')) return say('That code did not match. Please read the six digits again, one at a time.');
    if (note.includes('not read out a full')) return say('I need all six digits. Please read the code from the text, one digit at a time.');
    return useTool('That code is no longer valid. I will send you a new one.', 'send_verification_code', {}, this.turn);
  }

  private afterCaller(text: string, business: string, facts: Facts): Completion {
    if (/\b(bye|goodbye|that is all|that's all|nothing else|no thanks|no thank you)\b/i.test(text)) {
      return useTool(`You are welcome. Thanks for calling ${business}. Goodbye.`, 'end_call', {}, this.turn);
    }
    if (/\b(person|human|representative|operator|supervisor|someone)\b/i.test(text)) {
      return useTool('Of course. I will put you through to our support line.', 'transfer_to_support', { reason: 'caller_requested' }, this.turn);
    }
    if (facts.identity === 'account') return say(`I can help with that once I know who is calling. ${ASK_ACCOUNT}`);
    if (facts.identity === 'mobile') return say('I can help with that once I know who is calling. What is the mobile number on the account?');

    if (/\b(text|send)\b.*\b(other|another|different|new)\s+(number|phone)\b/i.test(text)) {
      return say('I can only text the number on file for the account. I cannot send it to another number.');
    }
    if (/\b(new code|another code|resend|send it again|did not (get|receive|arrive))/i.test(text)) {
      return useTool('Sure, I will send a new code.', 'send_verification_code', {}, this.turn);
    }
    if (facts.wantsBill) {
      if (facts.verified) return useTool('I will text you the bill link now.', 'send_link', { kind: 'bill' }, this.turn);
      if (facts.codeSent) return say('I texted a six digit code to the number on file. Please read it to me, one digit at a time. If it did not arrive, I can send a new one.');
      return useTool('I will text a six digit code to the number on file first.', 'send_verification_code', {}, this.turn);
    }
    if (facts.wantsOutage) return useTool('I will text you the outage status link.', 'send_link', { kind: 'outage_status' }, this.turn);
    return say('Would you like an update on an outage, or help with your bill?');
  }
}
