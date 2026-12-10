/**
 * Fills a demo run with data. It prepares an account on the mock Sent (a voice agent, a bound number, approved
 * templates) and plays three finished calls through the real agent, so that every row on the dashboard was
 * written by the same code that handles a live call. Nothing here is a real number, key or account.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_CUSTOMERS } from '../src/customers';
import { SentAdmin, type TemplateFile } from '../src/messenger';
import type { CustomerRecord, Store } from '../src/store';
import type { CallRecord, MockSent } from './mock-sent';

const ROOT = join(import.meta.dirname, '..');

/** The fictional number of the business that callers dial. */
export const DEMO_VOICE_NUMBER = '+14155550199';
/** The fictional support line that locked calls go to. */
export const DEMO_SUPPORT_NUMBER = '+14155550100';

const customer = (index: number) => DEMO_CUSTOMERS[index] as CustomerRecord;
const ELENA = customer(0);
const DANA = customer(2);
const MARCUS = customer(3);

export interface MockAccount {
  agentId: string;
  voiceNumber: string;
}

/** Creates the voice agent and the bound number on the mock, and creates and approves the two text templates. */
export async function prepareMockAccount(mock: MockSent, options: { supportNumber?: string; voiceNumber?: string } = {}): Promise<MockAccount> {
  const supportNumber = options.supportNumber ?? DEMO_SUPPORT_NUMBER;
  const voiceNumber = options.voiceNumber ?? DEMO_VOICE_NUMBER;
  const admin = new SentAdmin({ apiKey: mock.apiKey, baseURL: mock.restUrl });
  const agent = await admin.createAgent({ name: 'Brightline Fiber help desk', supportNumber });
  mock.addNumber(voiceNumber, agent.id);
  const dir = join(ROOT, 'templates');
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.json')).sort()) {
    const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as TemplateFile;
    await admin.createTemplate(file);
    mock.setTemplateStatus(file.name, 'APPROVED');
  }
  return { agentId: agent.id, voiceNumber };
}

/** The mobile number on an account as a caller says it: the ten digits without the country code. */
export const mobileOf = (customer: CustomerRecord) => customer.phone.slice(-10);

/** The digits as a caller reads them aloud, with spaces. */
export const asDigits = (code: string) => [...code].join(' ');

/** The code that was last texted to a number, read from the mock's record of messages. Used to play a caller who reads it back. */
export function lastCodeTexted(mock: MockSent, to: string, param: string): string | null {
  for (let index = mock.messages.length - 1; index >= 0; index--) {
    const message = mock.messages[index];
    if (message?.to === to && message.parameters[param]) return message.parameters[param] as string;
  }
  return null;
}

export interface SeedTarget {
  mock: MockSent;
  store: Store;
  /** The address of the app, such as http://127.0.0.1:8080. */
  appUrl: string;
  /** The webhook signing secret that the app was started with. */
  webhookSecret: string;
  /** The template variable that carries the code. */
  verificationParam: string;
}

async function waitForEnd(store: Store, callId: string): Promise<void> {
  for (let tries = 0; tries < 100; tries++) {
    if ((await store.getCall(callId))?.endedAt) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`The call ${callId} did not finish.`);
}

/** Plays the three calls and posts the delivery events of their texts to the app. Returns the calls in order. */
export async function seedDemoCalls(target: SeedTarget): Promise<CallRecord[]> {
  const { mock, store, verificationParam } = target;
  const records: CallRecord[] = [];

  const play = async (from: string, said: Parameters<MockSent['call']>[0]['said'], deliver: 'all' | 'first'): Promise<void> => {
    const before = mock.messages.length;
    const record = await mock.call({ from, said });
    await waitForEnd(store, record.callId);
    records.push(record);
    // With 'first', the text is posted with the status the mock reports right after the send (queued), so the dashboard has one text that is not delivered yet and Refresh status has something to show.
    const texted = mock.messages.slice(before);
    for (const [index, message] of texted.entries()) {
      if (deliver === 'first' && index === 0) {
        await mock.deliverMessageEvent(message.id, { url: `${target.appUrl}/webhooks/sent`, secret: target.webhookSecret });
        continue;
      }
      mock.setMessageStatus(message.id, 'DELIVERED');
      await mock.deliverMessageEvent(message.id, { url: `${target.appUrl}/webhooks/sent`, secret: target.webhookSecret });
    }
  };

  const readBack = (phone: string) => () => {
    const code = lastCodeTexted(mock, phone, verificationParam);
    return code ? asDigits(code) : 'I do not have the code';
  };
  const wrongCode = (phone: string, wrong: string) => () => asDigits(lastCodeTexted(mock, phone, verificationParam) === wrong ? '999999' : wrong);

  // Every call starts the same way: the caller says the account number, then the mobile number on the account, and says
  // yes after each read back. The server reads the digits, and the model is only told whether the details match.
  const identify = (customer: CustomerRecord) => [asDigits(customer.accountNumber), 'Yes.', asDigits(mobileOf(customer)), 'Yes.'];

  // 1. Verified: the caller reads the code back and gets the bill link.
  await play(ELENA.phone, [...identify(ELENA), 'I would like to see my bill.', readBack(ELENA.phone), 'No, that is all. Thank you, goodbye.'], 'all');
  // 2. The outage link needs only the identity check, with no code. The text is still on its way when the dashboard first loads.
  await play(DANA.phone, [...identify(DANA), 'Is there an outage in my area? My internet is down.', 'No, thanks. Goodbye.'], 'first');
  // 3. Three wrong codes: the call is locked, flagged and transferred.
  await play(MARCUS.phone, [...identify(MARCUS), 'I want to pay my bill.', wrongCode(MARCUS.phone, '111111'), wrongCode(MARCUS.phone, '222222'), wrongCode(MARCUS.phone, '333333')], 'all');
  return records;
}
