import { matchCustomer } from './customers';
import { type Completion, LLMError, type Message, type ToolResultItem } from './llm';
import { lastTwo, maskPhone } from './phone';
import type { Services } from './services';
import { CallContext, MAX_IDENTITY_MISMATCHES, outageSentence } from './tools';

/** What a conversation needs from a call. The Voice Agents session implements it, and tests use a recording stand in. */
export interface CallPort {
  /** `interruptible: false` keeps the caller's voice from cutting the agent off. */
  say(text: string, options?: { interruptible?: boolean }): void | Promise<void>;
  /** Resolves true when the call connected to the number. */
  transfer(number: string): Promise<boolean>;
  hangup(): Promise<void>;
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface ConversationInit {
  callId: string;
  sessionId: string;
  /** The caller ID as E.164, or null when the call has no number. */
  callerPhone: string | null;
  port: CallPort;
  timers?: Timers;
  /** How long the model may take before a filler phrase is spoken. */
  fillerMs?: number;
}

/** The call ended or the port failed, so nothing more can be said. */
class CallEnded extends Error {}

const MAX_TOOL_ROUNDS = 6;
const MAX_UTTERANCE_CHARS = 500;
const SPEECH_LIMIT = 900;

type CaptureMode = 'account' | 'mobile' | 'code';

/** What the server listens for: how many digits make a full reading (a longer one keeps its last `max`), and what the reading is called. */
const CAPTURE: Record<CaptureMode, { min: number; max: number; noun: string }> = {
  account: { min: 8, max: 8, noun: 'number' },
  mobile: { min: 10, max: 15, noun: 'number' },
  code: { min: 6, max: 6, noun: 'code' },
};

/**
 * A transcript that repeats a stretch of what the agent said in the last seconds is the agent's own voice coming back
 * through the microphone. Single words are not enough: a caller's plain sentence can be built from words that the
 * agent's lines hold between them ("I would like to see my bill, please"). A word counts as repeated only when it sits
 * in a run of three words that the agent said in that order.
 */
const ECHO_WINDOW_MS = 15_000;
const ECHO_SHARE = 0.6;
const ECHO_MIN_WORDS = 4;
const ECHO_RUN = 3;
/** A caller who repeats a short phrase of the agent, as in "is there an outage" after "help with an outage", is not an echo. */
const ECHO_MIN_MATCHES = 4;
/** What a model says when it announces an action that only a tool can carry out. */
const PROMISE = /\b(hold on|hold for|one moment|just a moment|a moment please|(i will|i['\u2019]ll|i am|i['\u2019]m|let me|i am going to|i['\u2019]m going to)( now)? (send|sending|text|texting|transfer|transferring|connect|connecting|put you|check|checking)|sending (you )?an? )/i;
/** A caller asked to read a code that no tool has sent: the model has skipped the step that texts it. */
const CODE_ASK = /\b(read|tell|say|give)\b.{0,40}\bcode\b/i;
const wordsOf = (text: string): string[] => text.toLowerCase().replace(/['\u2019]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];

const ASK_FOR_MOBILE = 'Identity check: the account number was received. Ask for the mobile number on the account.';

/**
 * The shape of what the caller said, for a log line: `d` for a digit word, `n4` for a numeral of four digits, and any
 * other word as letters only. No digit value can appear in it, and an odd word such as "crore" shows what the speech
 * engine wrote.
 */
function shapeOf(text: string): string {
  const tokens = text.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const shape = tokens.slice(0, 30).map((token) => {
    if (/^\d+$/.test(token)) return `n${token.length}`;
    if (Object.hasOwn(UNITS, token) || Object.hasOwn(TEENS, token) || Object.hasOwn(TENS, token)) return 'd';
    return token.slice(0, 12);
  });
  return shape.join(' ');
}
/** After this many unusable readings in a row the server says it is having trouble hearing, and starts counting again. */
const MAX_DIGIT_PROMPTS = 3;
/** The most digit readings one call may take, whatever they are for. Then the call goes to support. */
const MAX_CAPTURE_ROUNDS = 12;
const HEARING_TROUBLE = 'I am having trouble hearing the number. Please say it slowly, a few digits at a time.';
/** Speech counts as a reading with this many digits, or when it continues a partial reading, or when every word in it is a digit word. */
const MIN_CODE_DIGITS = 3;

const ASK_YES_OR_NO = 'Please say yes or no.';
const MAX_CREDENTIAL_REQUESTS = 3;
const CREDENTIAL_REFUSAL =
  'I cannot give out an account number or a password on a call. Your account number is on your bill and in your account email. I can connect you to support to reset your password if you like.';
const CREDENTIAL_GOODBYE = 'I cannot help with that on this call. Goodbye.';
const CREDENTIAL_NOTE = 'The caller asked for an account number or password, which was declined.';
/** What the model sees when the caller says yes to the offer of support after a declined request, so that the transfer rule has the caller's own request. */
const OFFER_ACCEPTED = 'Yes, please connect me to support.';
/** The caller's own words coming back through the microphone after the server read a number back. Digits would otherwise pass as a new reading. */
const READBACK_ECHO = /\bi heard\b.*\bis that right\b/i;

const CREDENTIAL_WORD = /\b(account (number|no|num|id)|password|passcode|pass code|pin|login|log in|username|user name)\b/;
const CREDENTIAL_ASK =
  /\b(give me|tell me|what is|what's|whats|read me|send me|i forgot|forgot|forgotten|don't know|do not know|dont know|can't remember|cannot remember|cant remember|reset|share|remind me)\b/;

/**
 * True when the caller asks the agent to tell or reset an account number, a password, a PIN or a login. Digits in the
 * speech mean the caller is giving a number, not asking for one, and "tell me your ..." is the agent's own request
 * repeated, not a request for the caller's.
 */
export function asksForCredentials(text: string): boolean {
  const lower = text.toLowerCase().replace(/\u2019/g, "'");
  if (/\b(tell|give|read|send|share) me your\b/.test(lower)) return false;
  return CREDENTIAL_WORD.test(lower) && CREDENTIAL_ASK.test(lower) && readDigits(text).digits.length < MIN_CODE_DIGITS;
}

export type Answer = 'yes' | 'no' | 'unclear';

const NO_WORDS = /\b(no|nope|nah|nay|wrong|incorrect|galat|nahi|nahin)\b/;
const YES_WORDS = /\b(yes|yeah|yea|yep|yup|correct|right|sure|okay|ok|absolutely|exactly|haan|han)\b/;

/** Reads a yes or a no from a short answer. Punctuation and extra words are ignored, "not right" is a no, and an answer with both is unclear. "ji" alone agrees and "ji nahi" refuses. */
export function parseAnswer(text: string): Answer {
  const said = wordsOf(text)
    .join(' ')
    .replace(/\bnot (right|correct|true)\b/g, 'no')
    .replace(/\bnot (sure|certain)\b/g, 'unsure');
  const no = NO_WORDS.test(said);
  const yes = YES_WORDS.test(said) || (!no && /\bji\b/.test(said));
  if (yes && no) return 'unclear';
  return no ? 'no' : yes ? 'yes' : 'unclear';
}

const spaced = (digits: string): string => [...digits].join(' ');

const UNITS: Record<string, string> = {
  zero: '0', oh: '0', o: '0', nil: '0', nought: '0', naught: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const TEENS: Record<string, string> = { ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19' };
const TENS: Record<string, string> = { twenty: '2', thirty: '3', forty: '4', fourty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9' };
const REPEATERS: Record<string, number> = { double: 2, triple: 3, treble: 3 };
/** Words that come with numbers and mean no digit. They do not end a run. */
const NOISE = new Set(['hundred', 'thousand', 'lakh', 'and', 'plus']);

export interface DigitReading {
  /** Every digit heard, in order. Filler words are ignored. */
  digits: string;
  /** True when the speech held at least one digit or number word. */
  found: boolean;
  /** How many words and numbers the speech held, not counting punctuation. Tells a reading from a sentence that holds a digit. */
  words: number;
}

/**
 * Reads the digits in what a caller said: "four eight two", "4 8 2", "482", "oh" for zero, "double four", and tens and
 * teens as people say a number in pairs: "eighty four" is 84, "forty" is 40, "nineteen" is 19. "hundred", "thousand",
 * "and" and "plus" mean no digit. Other words are ignored. An "oh" counts only inside a run of digits, and an "oh,"
 * that opens the run is an interjection. An "oh" that starts or ends a run of more than `limit` digits is dropped too.
 */
export function readDigits(speech: string, limit = 6): DigitReading {
  const tokens = speech.toLowerCase().match(/[a-z]+|\d+|[,.;:!?]/g) ?? [];
  const isPunctuation = (token: string | undefined) => token !== undefined && /^[,.;:!?]$/.test(token);
  const heard: { digit: string; oh: boolean }[] = [];
  let run: { digit: string; oh: boolean; punctuationNext: boolean }[] = [];
  let repeat = 1;

  // A run is the digits and "oh" words between two other words. It counts only when it holds a real digit.
  const endRun = () => {
    if (run.some((item) => !item.oh)) {
      let start = 0;
      while (run[start]?.oh && run[start]?.punctuationNext) start++;
      for (const item of run.slice(start)) heard.push({ digit: item.digit, oh: item.oh });
    }
    run = [];
  };
  // "double" and "triple" repeat the first digit of what follows.
  const push = (digits: string, oh = false, punctuationNext = false) => {
    [...digits].forEach((digit, index) => {
      for (let n = 0; n < (index === 0 ? repeat : 1); n++) run.push({ digit, oh, punctuationNext });
    });
    repeat = 1;
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as string;
    if (/^\d+$/.test(token)) push(token);
    else if (Object.hasOwn(REPEATERS, token)) repeat = REPEATERS[token] as number;
    else if (Object.hasOwn(TEENS, token)) push(TEENS[token] as string);
    else if (Object.hasOwn(TENS, token)) {
      // "eighty four" is 84 and "eighty" alone is 80. A zero word after it is a digit of its own: "eighty oh five" is 80 then 0 and 5.
      const next = tokens[index + 1];
      const unit = next !== undefined && Object.hasOwn(UNITS, next) && UNITS[next] !== '0' ? (UNITS[next] as string) : null;
      push(`${TENS[token]}${unit ?? '0'}`);
      if (unit !== null) index++;
    } else if (Object.hasOwn(UNITS, token)) push(UNITS[token] as string, token === 'oh' || token === 'o', isPunctuation(tokens[index + 1]));
    else if (!NOISE.has(token) && !isPunctuation(token)) {
      endRun();
      repeat = 1;
    }
  }
  endRun();

  while (heard.length > limit && heard[0]?.oh) heard.shift();
  while (heard.length > limit && heard[heard.length - 1]?.oh) heard.pop();
  const words = tokens.filter((token) => !isPunctuation(token)).length;
  return { digits: heard.map((item) => item.digit).join(''), found: heard.length > 0, words };
}

/** Removes characters a speech engine reads badly and shortens a reply that is too long to listen to. */
export function speechClean(text: string): string {
  const cleaned = text
    .replace(/\s*[\u2014\u2013]\s*/g, ', ')
    .replace(/[*_`#>~|[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= SPEECH_LIMIT) return cleaned;
  const cut = cleaned.slice(0, SPEECH_LIMIT);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 0 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(' '));
}

/** What one model request and its tools did, for one log line. It holds names, outcomes and times, never speech or digits. */
interface TurnLog {
  n: number;
  modelMs: number | null;
  tools: string[];
  notes: string[];
}

/** Times under ten seconds in milliseconds, longer ones in seconds, so that a log line never holds a long digit run. */
const span = (ms: number): string => (ms < 10_000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const toolLabel = (name: string): string => name.replace(/[^a-z_]/gi, '').slice(0, 40) || 'unknown';

interface Utterance {
  text: string;
  correction: boolean;
}

/**
 * One call. It keeps the history, applies the state machine, and speaks through the port. While a code is awaited,
 * the digits the caller says go to the server check and nowhere else: not to the model, the store or the log.
 */
export class Conversation {
  readonly ctx: CallContext;
  private readonly history: Message[] = [];
  private readonly pending: Utterance[] = [];
  private readonly timers: Timers;
  private readonly fillerMs: number;
  private readonly startedAt: number;
  private readonly port: CallPort;
  private current: Promise<void> = Promise.resolve();
  private draining = false;
  private ended = false;
  private turns = 0;
  private lastUserIndex: number | null = null;
  private mutationsAtUser = 0;
  private inflight: AbortController | null = null;
  private digitBuffer = '';
  private digitPrompts = 0;
  private captureRounds = 0;
  /** What the last reading of digits did, so that a correction of it is not checked as a new guess. */
  private lastDigitRead: 'checked' | 'partial' | null = null;
  private bufferBeforeRead = '';
  private readonly silenceMs: number;
  private silenceTimer: unknown = null;
  private silences = 0;
  private modelTurns = 0;
  private lastReadMode: CaptureMode | null = null;
  private spokenLines: { at: number; words: string[] }[] = [];
  private echoes = 0;
  /** The mobile number heard, kept in memory only while the caller confirms it. Never logged or stored. */
  private pendingMobile: string | null = null;
  private unclearAnswers = 0;
  /** The server offered to connect the caller to support, and the next words may accept it. */
  private supportOffered = false;
  private credentialRequests = 0;
  /** The last words were a yes or no, or a request the server refused, so a corrected transcript of them changes nothing. */
  private lastSettled = false;

  constructor(
    private readonly services: Services,
    private readonly init: ConversationInit,
  ) {
    this.port = init.port;
    this.timers = init.timers ?? realTimers;
    this.fillerMs = init.fillerMs ?? 2500;
    this.silenceMs = services.config.call.silenceSeconds * 1000;
    this.startedAt = services.clock();
    this.ctx = new CallContext(init.callId, init.callerPhone, services.store, services.clock, services.log);
  }

  /** True once the call is over from the agent's side. */
  get done(): boolean {
    return this.ended;
  }

  /** What the model has been shown so far. A copy, for tests and the dashboard. */
  get messages(): Message[] {
    return this.history.map((message) => ({ ...message }));
  }

  async start(): Promise<void> {
    const { clock, greeting } = this.services;
    const started = { id: this.init.callId, sessionId: this.init.sessionId, callerMasked: this.init.callerPhone ? maskPhone(this.init.callerPhone) : null };
    const now = clock();
    this.ctx.persist((store) => store.startCall(started, now));
    // Caller ID is logged and nothing more: it identifies nobody. The caller says the account number and the mobile number on it.
    this.ctx.event('call_started', { callerId: this.init.callerPhone ? 'present' : 'absent' });
    this.history.push(
      message('user', 'The call has connected. The system checks who the caller is: first the account number, then the mobile number on the account.'),
      message('assistant', greeting),
    );
    this.ctx.setState('awaiting_account');
    try {
      await this.speak(greeting);
    } catch (error) {
      if (!(error instanceof CallEnded)) throw error;
    }
    this.armSilence();
  }

  /** Takes one utterance. It returns at once, so a slow model never blocks the session. */
  hear(text: string, correction = false): void {
    // Counts and the state only, never the words: a line per user.said shows what reached the agent and in what state.
    this.services.log.info(`heard: ${wordsOf(text).length} words, correction=${correction}, state=${this.ctx.state}`);
    if (this.ended) return;
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(cleaned)) return;
    // The agent's own words coming back through the microphone are not the caller. They are dropped without touching the request in flight.
    if (this.isEcho(cleaned)) {
      this.echoes++;
      return;
    }
    const last = this.pending[this.pending.length - 1];
    if (correction && last) last.text = cleaned;
    else this.pending.push({ text: cleaned, correction });
    this.disarmSilence();
    this.silences = 0;
    this.inflight?.abort();
    if (!this.draining) {
      this.draining = true;
      this.current = this.drain().catch((error: unknown) => {
        this.services.log.warn(`Call ${this.init.callId} stopped on an error: ${error instanceof Error ? error.name : 'unknown'}`);
        this.finish('internal_error');
      });
    }
  }

  /** Resolves once every heard utterance has been answered. */
  async idle(): Promise<void> {
    while (this.draining) await this.current;
    await this.ctx.flush();
  }

  /** The call left the agent. Records the end once and drops any request in flight. */
  async end(reason: string): Promise<void> {
    this.inflight?.abort();
    this.finish(reason);
    await this.ctx.flush();
  }

  private finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.disarmSilence();
    const now = this.services.clock();
    this.ctx.persist((store) => store.endCall(this.init.callId, reason, now));
    this.ctx.event('ended', { reason });
  }

  private armSilence(): void {
    this.disarmSilence();
    if (this.ended) return;
    // A caller who has to find a text message gets twice as long.
    const ms = this.ctx.state === 'awaiting_code' ? this.silenceMs * 2 : this.silenceMs;
    this.silenceTimer = this.timers.setTimeout(() => void this.onSilence(), ms);
  }

  private disarmSilence(): void {
    if (this.silenceTimer !== null) this.timers.clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  /** The caller has said nothing for a while: ask once whether they are there, then end the call politely. */
  private async onSilence(): Promise<void> {
    this.silenceTimer = null;
    if (this.ended || this.draining || this.pending.length > 0) return;
    this.silences++;
    this.ctx.event('silence', { count: this.silences });
    try {
      if (this.silences === 1) {
        this.services.log.info('server line spoken: silence prompt');
        await this.say('Are you still there?');
        this.armSilence();
        return;
      }
      await this.leave('silence', 'I have not heard anything, so I will end the call now. Goodbye.');
    } catch (error) {
      if (!(error instanceof CallEnded)) this.services.log.warn(`Call ${this.init.callId} hit an error on silence: ${error instanceof Error ? error.name : 'unknown'}`);
      this.finish(error instanceof CallEnded ? 'call_ended' : 'internal_error');
    }
  }

  private async drain(): Promise<void> {
    try {
      while (!this.ended && this.pending.length > 0) {
        const item = this.pending.shift() as Utterance;
        try {
          await this.handle(item);
        } catch (error) {
          if (error instanceof CallEnded) {
            this.finish('call_ended');
            break;
          }
          this.services.log.warn(`Call ${this.init.callId} hit an unexpected error: ${error instanceof Error ? error.name : 'unknown'}`);
          try {
            await this.fallBack('an internal error', 'Sorry, something went wrong on my side.');
          } catch (inner) {
            this.finish(inner instanceof CallEnded ? 'call_ended' : 'internal_error');
            break;
          }
        }
      }
    } finally {
      this.draining = false;
      this.armSilence();
    }
  }

  private async handle(item: Utterance): Promise<void> {
    const { config, clock } = this.services;
    if (!item.correction) this.turns++;
    if (this.turns > config.call.maxTurns) return this.leave('turn_limit', 'I am sorry, we have talked for a long time, so I have to end the call now. Please call back if you need more help. Goodbye.');
    if ((clock() - this.startedAt) / 1000 >= config.call.maxCallSeconds) return this.leave('time_limit', 'I am sorry, this call has reached its time limit. Please call back if you need more help. Goodbye.');

    const mode = this.captureMode();
    const confirming = this.confirmMode();
    if (mode) this.services.log.info(`capture ${mode} shape: ${shapeOf(item.text)}`);
    else if (confirming) this.services.log.info(`confirm ${confirming} shape: ${shapeOf(item.text)}`);

    if (item.correction && this.lastSettled) {
      this.services.log.info('ignored a corrected transcript of words that were already handled');
      return this.reaskIfCancelled();
    }
    // A corrected transcript of a reading never goes to the model, and never counts as a new try.
    if (item.correction && this.lastDigitRead !== null) return this.correctReading(item.text);
    this.lastSettled = false;

    // The agent never has an account number or a password, and the model is not asked to find words for refusing.
    if (asksForCredentials(item.text)) return this.refuseCredentials();

    let offerAccepted = false;
    if (this.supportOffered) {
      this.supportOffered = false;
      offerAccepted = parseAnswer(item.text) === 'yes';
    }
    if (!offerAccepted) {
      if (confirming) return this.answer(confirming, item.text);
      if (mode) {
        const reading = readDigits(item.text, CAPTURE[mode].max);
        if (this.isCodeReading(reading)) {
          this.lastUserIndex = null;
          const note = await this.takeDigits(mode, reading.digits);
          if (note === null) return;
          this.history.push(message('user', note));
          return this.respond();
        }
      }
    }
    this.lastDigitRead = null;

    const source = offerAccepted ? OFFER_ACCEPTED : item.text;
    const text = source.length > MAX_UTTERANCE_CHARS ? source.slice(0, MAX_UTTERANCE_CHARS) : source;
    const replaces = item.correction && this.lastUserIndex !== null;
    this.ctx.noteUtterance(text, replaces);
    if (replaces) {
      if (this.ctx.mutations === this.mutationsAtUser) {
        this.history.length = this.lastUserIndex as number;
        this.history.push(message('user', text));
      } else {
        this.history.push(message('user', `The caller's last words were transcribed again. They actually said: ${text}`));
      }
    } else {
      this.lastUserIndex = this.history.length;
      this.mutationsAtUser = this.ctx.mutations;
      this.history.push(message('user', text));
    }
    return this.respond();
  }

  /**
   * Sent re-transcribes the caller's last words after a pause and says so with `correction`. When the last words were
   * digits, the new transcript replaces them: a partial reading is replaced by it, a number that is being confirmed is
   * replaced and read back again when it differs, and a reading that was already compared is left alone, so that
   * nothing is compared twice and no attempt is spent on a better transcript of the same words.
   */
  private async correctReading(text: string): Promise<void> {
    const previous = this.lastReadMode;
    const reading = readDigits(text, previous ? CAPTURE[previous].max : 6);
    if (!reading.found || previous === null) return this.ignoreCorrection();

    if (this.lastDigitRead === 'partial') {
      const mode = this.captureMode();
      if (mode !== previous) return this.ignoreCorrection();
      this.digitBuffer = this.bufferBeforeRead;
      const note = await this.takeDigits(mode, reading.digits);
      if (note === null) return;
      this.history.push(message('user', note));
      return this.respond();
    }

    const confirming = this.confirmMode();
    if (confirming && previous === confirming) {
      const digits = reading.digits.slice(-CAPTURE[confirming].max);
      const kept = confirming === 'account' ? this.ctx.pendingAccount : this.pendingMobile;
      if (digits.length < CAPTURE[confirming].min || digits === kept) return this.ignoreCorrection();
      this.services.log.info(`capture ${confirming}: replaced by a corrected transcript`);
      await this.readBack(confirming, digits);
      return;
    }
    return this.ignoreCorrection();
  }

  private ignoreCorrection(): Promise<void> {
    this.services.log.info('ignored a corrected transcript of a reading that was already handled');
    return this.reaskIfCancelled();
  }

  /** A transcript that changes nothing still cancelled the request in flight. When the model owes an answer, it is asked again. */
  private async reaskIfCancelled(): Promise<void> {
    if (this.history[this.history.length - 1]?.role === 'user') await this.respond();
  }

  /** Answers a request for an account number or a password with a fixed line. Too many of them end the call. */
  private async refuseCredentials(): Promise<void> {
    this.lastSettled = true;
    this.lastDigitRead = null;
    this.lastUserIndex = null;
    this.credentialRequests++;
    this.ctx.event('credential_request_refused', { count: this.credentialRequests });
    this.history.push(message('user', CREDENTIAL_NOTE));
    if (this.credentialRequests > MAX_CREDENTIAL_REQUESTS) {
      this.ctx.persist((store) => store.flagCall(this.init.callId, 'credential_requests'));
      return this.leave('credential_requests', CREDENTIAL_GOODBYE);
    }
    this.supportOffered = true;
    this.services.log.info('server line spoken: declined a request for credentials');
    await this.say(CREDENTIAL_REFUSAL);
  }

  /** Reads the number back and waits for yes or no. The line is spoken only: it is not logged, stored or shown to the model. */
  private async readBack(mode: 'account' | 'mobile', digits: string): Promise<null> {
    if (mode === 'account') {
      this.ctx.pendingAccount = digits;
      this.ctx.setState('confirming_account');
    } else {
      this.pendingMobile = digits;
      this.ctx.setState('confirming_mobile');
    }
    this.ctx.event('identity_step', { step: `${mode}_confirming` });
    this.unclearAnswers = 0;
    this.services.log.info(`server line spoken: read back the ${mode} number`);
    await this.speak(mode === 'account' ? `I heard ${spaced(digits)}. Is that right?` : `I heard a number ending in ${spaced(digits.slice(-4))}. Is that right?`);
    return null;
  }

  /** Drops a number that was read back, and waits for it again. A confirmed account number stays. */
  private forget(mode: 'account' | 'mobile'): void {
    if (mode === 'account') {
      this.ctx.pendingAccount = null;
      this.ctx.setState('awaiting_account');
    } else {
      this.pendingMobile = null;
      this.ctx.setState('awaiting_mobile');
    }
  }

  /** The caller answers the read back. Yes moves on. No asks again and is not a mismatch, but it uses a capture round. */
  private async answer(mode: 'account' | 'mobile', text: string): Promise<void> {
    const reading = readDigits(text, CAPTURE[mode].max);
    if (this.isCodeReading(reading)) {
      // The caller said the number again instead of yes or no: that is a new reading.
      this.unclearAnswers = 0;
      this.forget(mode);
      this.lastUserIndex = null;
      const note = await this.takeDigits(mode, reading.digits);
      if (note === null) return;
      this.history.push(message('user', note));
      return this.respond();
    }
    const answer = parseAnswer(text);
    this.lastDigitRead = null;
    this.lastUserIndex = null;
    if (answer === 'unclear' && this.unclearAnswers++ === 0) {
      this.services.log.info('server line spoken: asked for yes or no');
      await this.say(ASK_YES_OR_NO);
      return;
    }
    this.unclearAnswers = 0;
    this.lastSettled = true;
    if (answer === 'yes') {
      this.ctx.event('identity_step', { step: `${mode}_confirmed` });
      if (mode === 'account') {
        this.ctx.setState('awaiting_mobile');
        this.history.push(message('user', ASK_FOR_MOBILE));
        return this.respond();
      }
      const mobile = this.pendingMobile ?? '';
      this.pendingMobile = null;
      const note = await this.checkIdentity(mobile);
      if (note === null) return;
      this.history.push(message('user', note));
      return this.respond();
    }
    this.ctx.event('identity_step', { step: `${mode}_rejected` });
    this.forget(mode);
    if (!(await this.spendRound())) return;
    this.services.log.info('server line spoken: asked for the number again');
    await this.say(`Sorry about that. Please say the ${mode} number again.`);
  }

  /** One more capture round, up to the cap. Past it the call goes to support. Returns false then. */
  private async spendRound(): Promise<boolean> {
    if (++this.captureRounds <= MAX_CAPTURE_ROUNDS) return true;
    this.services.log.info('capture rounds used up for this call');
    this.ctx.event('identity_step', { step: 'capture_failed', rounds: this.captureRounds - 1 });
    await this.lockCall('capture_failed', 'I am having trouble hearing you.');
    return false;
  }

  /** Which digits the server is listening for, from the state of the call. Null when it is not listening for any. */
  private captureMode(): CaptureMode | null {
    switch (this.ctx.state) {
      case 'awaiting_account':
        return 'account';
      case 'awaiting_mobile':
        return 'mobile';
      case 'awaiting_code':
        return 'code';
      default:
        return null;
    }
  }

  /** Which number the caller is confirming, from the state of the call. */
  private confirmMode(): 'account' | 'mobile' | null {
    switch (this.ctx.state) {
      case 'confirming_account':
        return 'account';
      case 'confirming_mobile':
        return 'mobile';
      default:
        return null;
    }
  }

  /**
   * Takes digits the caller said. Returns the note for the model, or null when the server dealt with the turn itself.
   * Readings add up in memory, and a reading longer than the number needs keeps its last digits, so a caller who starts
   * again after a stumble still gets what they said last. A reading that is too short says only how many digits were
   * heard, never which. The digits go nowhere else, and a partial reading does not use up an attempt.
   */
  private async takeDigits(mode: CaptureMode, heard: string): Promise<string | null> {
    const spec = CAPTURE[mode];
    this.bufferBeforeRead = this.digitBuffer;
    this.lastReadMode = mode;
    if (!(await this.spendRound())) return null;
    const had = this.digitBuffer.length;
    const joined = this.digitBuffer + heard;
    const have = Math.min(joined.length, spec.max);
    const candidate = joined.length >= spec.min ? joined.slice(-spec.max) : null;
    this.lastDigitRead = candidate === null ? 'partial' : 'checked';
    this.services.log.info(`capture ${mode}: heard ${heard.length} digits, have ${have}/${spec.min}`);

    if (candidate === null) {
      this.digitBuffer = joined;
      this.ctx.event(mode === 'code' ? 'code_step' : 'identity_step', { step: `${mode}_partial`, have, need: spec.min });
      if (++this.digitPrompts >= MAX_DIGIT_PROMPTS) {
        this.digitPrompts = 0;
        this.ctx.event(mode === 'code' ? 'code_step' : 'identity_step', { step: 'hearing_trouble', have, need: spec.min });
        this.services.log.info('server line spoken: trouble hearing the digits');
        await this.say(HEARING_TROUBLE);
        return null;
      }
      const heardSoFar = `${have} ${have === 1 ? 'digit' : 'digits'}`;
      this.services.log.info('server line spoken: counted the digits');
      await this.say(had === 0 ? `I heard ${heardSoFar}. Please say the whole ${spec.noun} again.` : `I heard ${heardSoFar}. I need ${spec.min}. Please say the rest.`);
      return null;
    }

    this.digitBuffer = '';
    this.digitPrompts = 0;
    if (mode === 'account' || mode === 'mobile') return this.readBack(mode, candidate);
    return this.checkCode(candidate);
  }

  /** Compares the account number and the mobile number with a customer. A mismatch says nothing about which one was wrong. */
  private async checkIdentity(mobile: string): Promise<string | null> {
    const { limits, store } = this.services;
    const account = this.ctx.pendingAccount ?? '';
    this.ctx.pendingAccount = null;
    if (!(await limits.lookupAllowed(this.init.callerPhone))) {
      this.ctx.event('identity_blocked', { reason: 'too many unmatched lookups this hour' });
      await this.lockCall('too many unmatched lookups this hour', 'I cannot check those details right now.');
      return null;
    }
    const customer = await matchCustomer(store, account, mobile);
    if (customer) {
      this.ctx.identify(customer);
      this.ctx.event('identity_checked', { result: 'match' });
      return `Identity check: the details match. The number on file ends in ${lastTwo(customer.phone)}. ${outageSentence(customer)}`;
    }
    this.ctx.mismatches++;
    await limits.recordLookupFailure(this.init.callerPhone);
    this.ctx.event('identity_checked', { result: 'mismatch', attempt: this.ctx.mismatches });
    if (this.ctx.mismatches >= MAX_IDENTITY_MISMATCHES) {
      await this.lockCall('too many details that do not match', 'Those details did not match, and there have been too many tries.');
      return null;
    }
    this.ctx.setState('awaiting_account');
    const left = MAX_IDENTITY_MISMATCHES - this.ctx.mismatches;
    return `Identity check: those details do not match, ${left} ${left === 1 ? 'attempt' : 'attempts'} left. Ask for the account number again.`;
  }

  private async checkCode(digits: string): Promise<string | null> {
    const result = await this.services.verification.check(this.init.callId, digits);
    this.ctx.event('code_checked', { result: result.kind, ...(result.kind === 'wrong' ? { attemptsLeft: result.attemptsLeft } : {}) });
    switch (result.kind) {
      case 'verified':
        this.ctx.setState('verified');
        return 'Code check: the code was correct.';
      case 'wrong':
        return `Code check: the code was wrong, ${result.attemptsLeft} ${result.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`;
      case 'expired':
        this.ctx.setState('identified');
        return 'Code check: the code has expired. A new code can be sent.';
      case 'none':
        this.ctx.setState('identified');
        return 'Code check: there is no active code. A new code can be sent.';
      case 'locked':
        await this.lockCall('too many wrong verification codes', 'That code did not match, and there have been too many tries.');
        return null;
    }
  }

  /** Locks the call, flags it, and hands it to support. */
  private async lockCall(flag: string, apology: string): Promise<void> {
    this.ctx.setState('locked');
    this.ctx.persist((store) => store.flagCall(this.init.callId, flag));
    this.ctx.event('locked');
    await this.fallBack(flag, `${apology} For your security, I will transfer you to our support line.`);
  }

  /** True for speech that reads out digits: three or more, or more of them than other words while a partial reading waits, or nothing but digit words ("eighty four"). */
  private isCodeReading(reading: DigitReading): boolean {
    if (reading.digits.length >= MIN_CODE_DIGITS) return true;
    if (this.digitBuffer !== '' && reading.found && reading.digits.length / reading.words >= 0.5) return true;
    return reading.digits.length >= 2 && reading.digits.length / reading.words >= 0.9;
  }

  /** True when most of the words repeat the agent's last lines in order, and the speech holds no digit reading. */
  private isEcho(text: string): boolean {
    if (READBACK_ECHO.test(text)) return true;
    if (readDigits(text).digits.length >= MIN_CODE_DIGITS) return false;
    const words = wordsOf(text);
    if (words.length < ECHO_MIN_WORDS) return false;
    const now = this.services.clock();
    const runs = new Set<string>();
    for (const line of this.spokenLines) {
      if (now - line.at > ECHO_WINDOW_MS) continue;
      for (let at = 0; at + ECHO_RUN <= line.words.length; at++) runs.add(line.words.slice(at, at + ECHO_RUN).join(' '));
    }
    const repeated = new Set<number>();
    for (let at = 0; at + ECHO_RUN <= words.length; at++) {
      if (!runs.has(words.slice(at, at + ECHO_RUN).join(' '))) continue;
      for (let word = at; word < at + ECHO_RUN; word++) repeated.add(word);
    }
    return repeated.size >= ECHO_MIN_MATCHES && repeated.size / words.length >= ECHO_SHARE;
  }

  /** Asks the model and carries out its tools until it has said what it has to say. Logs one line per model turn. */
  private async respond(): Promise<void> {
    const state = { emptyAnswers: 0, nudged: false };
    for (let round = 0; !this.ended; round++) {
      if (round >= MAX_TOOL_ROUNDS) {
        this.services.log.info('server line spoken: too many tool rounds');
        return this.say('Sorry, I got stuck on that. Could you say it again?');
      }
      const turn: TurnLog = { n: ++this.modelTurns, modelMs: null, tools: [], notes: [] };
      let stop: boolean;
      try {
        stop = await this.round(turn, state);
      } finally {
        this.logTurn(turn);
      }
      if (stop) return;
    }
  }

  /** One model request and the tools it asked for. Returns true when the turn is finished. */
  private async round(turn: TurnLog, state: { emptyAnswers: number; nudged: boolean }): Promise<boolean> {
    const completion = await this.think(turn);
    if (!completion) return true;
    const text = speechClean(completion.text);
    if (!text && completion.toolCalls.length === 0) {
      // Some models answer a tool result with nothing at all. Ask once more, then speak, so that the caller is never left in silence.
      this.ctx.event('empty_answer', { count: state.emptyAnswers + 1 });
      if (state.emptyAnswers++ === 0) {
        turn.notes.push('empty answer, asked again');
        this.history.push(message('user', 'The caller is waiting. Answer them now in one short sentence.'));
        return false;
      }
      turn.notes.push('empty answer, fallback line spoken');
      await this.say('Sorry, I did not catch that. Could you say it again?');
      return true;
    }
    if (this.ctx.customer) this.ctx.turnsSinceIdentified++;
    if (text) this.ctx.lastModelText = text;
    this.history.push({ role: 'assistant', text, toolCalls: completion.toolCalls, toolResults: [] });
    if (text) await this.speak(text);
    if (completion.toolCalls.length === 0) {
      // Some models announce an action ("one moment, I will send the code") and stop. The caller would wait for something that never happens.
      const skipped = PROMISE.test(text) || (CODE_ASK.test(text) && this.ctx.state === 'identified');
      if (skipped && !state.nudged) {
        state.nudged = true;
        turn.notes.push('promised an action without a tool, asked again');
        this.history.push(
          message(
            'user',
            'You told the caller you would act, or asked for a code, but you called no tool, so nothing has been sent. Call the tool now and do not repeat yourself: send_verification_code to text a code, send_link to text a link, transfer_to_support for a person. If it is not possible, tell the caller plainly.',
          ),
        );
        return false;
      }
      return true;
    }
    if (await this.runTools(completion.toolCalls, text !== '', turn)) return true;
    return this.pending.length > 0;
  }

  private logTurn(turn: TurnLog): void {
    const parts = [turn.modelMs === null ? 'model not asked' : `model ${span(turn.modelMs)}`];
    if (turn.tools.length > 0) parts.push(`tools: ${turn.tools.join(', ')}`);
    parts.push(...turn.notes);
    if (this.echoes > 0) {
      parts.push(this.echoes > 1 ? `ignored echo x${this.echoes}` : 'ignored echo');
      this.echoes = 0;
    }
    this.services.log.info(`turn ${turn.n}: ${parts.join(', ')}`);
  }

  /** Asks the model once. Returns null when the caller spoke first, so the answer would be stale, or when the call ended. */
  private async think(turn: TurnLog): Promise<Completion | null> {
    const { llm, systemPrompt, tools, log } = this.services;
    const controller = new AbortController();
    this.inflight = controller;
    const started = performance.now();
    let filler: unknown;
    try {
      filler = this.timers.setTimeout(() => {
        if (controller.signal.aborted || this.ended) return;
        turn.notes.push('filler spoken, model slow');
        this.speak('One moment.', true).catch(() => undefined);
      }, this.fillerMs);
      const completion = await llm.complete(systemPrompt, this.history, tools.specs, controller.signal);
      if (controller.signal.aborted || this.ended) {
        turn.notes.push('answer dropped, the caller spoke first');
        return null;
      }
      return completion;
    } catch (error) {
      if (controller.signal.aborted || this.ended) {
        turn.notes.push('request cancelled, the caller spoke first');
        return null;
      }
      const kind = error instanceof LLMError ? error.kind : 'unknown';
      turn.notes.push(`model failed (${kind})`);
      log.warn(`The language model failed on call ${this.init.callId} (${kind}).`);
      this.ctx.event('llm_error', { kind });
      turn.modelMs = Math.round(performance.now() - started);
      await this.fallBack('the language model was unavailable', 'I am sorry, I am having trouble on my side.');
      return null;
    } finally {
      turn.modelMs ??= Math.round(performance.now() - started);
      this.timers.clearTimeout(filler);
      this.inflight = null;
    }
  }

  /** Runs the tools of one model turn. Returns true when the call is over or handed on. */
  private async runTools(calls: Message['toolCalls'], spoke: boolean, turn: TurnLog): Promise<boolean> {
    const { tools, config } = this.services;
    const results: ToolResultItem[] = [];
    let action: 'transfer' | 'end' | null = null;
    let actionIndex = 0;
    let reason: string | null = null;
    // A tool can be slow, for example a text that waits on Sent. The caller hears that something is happening.
    const filler = this.timers.setTimeout(() => {
      if (this.ended) return;
      turn.notes.push('filler spoken, tool slow');
      this.speak('One moment while I take care of that.', true).catch(() => undefined);
    }, this.fillerMs);
    try {
      for (const [index, call] of calls.entries()) {
        if (this.ended) return true;
        const toolStarted = performance.now();
        const outcome = await tools.run(this.ctx, call);
        turn.tools.push(`${toolLabel(call.name)} ${outcome.isError ? 'error' : 'ok'} ${span(Math.round(performance.now() - toolStarted))}`);
        this.ctx.event('tool', { name: call.name.slice(0, 40), ok: !outcome.isError });
        if (outcome.action && !action) {
          action = outcome.action;
          actionIndex = index;
          reason = outcome.reason;
        }
        results.push({ callId: call.id, content: outcome.text, isError: outcome.isError });
      }
    } finally {
      this.timers.clearTimeout(filler);
    }
    this.digitBuffer = '';
    this.digitPrompts = 0;

    if (action === 'end') {
      if (!spoke) await this.say(`Thank you for calling ${config.businessName}. Goodbye.`);
      await this.hangup('agent_hung_up');
      return true;
    }
    if (action === 'transfer') {
      if (await this.transfer(reason ?? 'requested', spoke ? null : 'Let me put you through to our support line.')) return true;
      const failed = results[actionIndex];
      if (failed) results[actionIndex] = { ...failed, content: 'The transfer did not connect. Apologize and keep helping the caller.', isError: true };
    }
    this.history.push({ role: 'user', text: '', toolCalls: [], toolResults: results });
    return false;
  }

  /** Puts the call through to the support line. Returns true when it connected. */
  private async transfer(reason: string, line: string | null): Promise<boolean> {
    if (line) await this.say(line);
    this.ctx.event('transfer_requested', { reason });
    let connected = false;
    try {
      connected = await this.port.transfer(this.services.config.supportNumber);
    } catch {
      connected = false;
    }
    if (!connected) {
      this.ctx.event('transfer_failed', { reason });
      return false;
    }
    this.ctx.persist((store) => store.markTransferred(this.init.callId));
    this.ctx.event('transferred', { reason });
    this.finish('transferred');
    return true;
  }

  /** Apologizes and hands the call to support. When support cannot be reached, says goodbye and hangs up. */
  private async fallBack(reason: string, apology: string): Promise<void> {
    this.services.log.info(`fallback line spoken: ${reason}`);
    if (await this.transfer(reason, `${apology} Let me put you through to our support line.`)) return;
    await this.say('I could not reach the support line. Please call back in a few minutes. Goodbye.');
    await this.hangup('agent_hung_up');
  }

  private async leave(reason: string, farewell: string): Promise<void> {
    this.services.log.info(`fallback line spoken: ${reason}`);
    await this.say(farewell);
    await this.hangup(reason);
  }

  private async hangup(reason: string): Promise<void> {
    try {
      await this.port.hangup();
    } catch {
      // The call is already gone, which is what a hang up wants.
    }
    this.finish(reason);
  }

  /** Speaks and records it in the history, for words the server chose rather than the model. */
  private async say(text: string): Promise<void> {
    this.history.push(message('assistant', text));
    await this.speak(text);
  }

  /** Speaks a line. Only the caller can cut it off, and only when SPEECH_INTERRUPTIBLE is on. A filler is never interruptible. */
  private async speak(text: string, filler = false): Promise<void> {
    const cleaned = speechClean(text);
    if (!cleaned) return;
    this.spokenLines.push({ at: this.services.clock(), words: wordsOf(cleaned) });
    this.spokenLines = this.spokenLines.slice(-12);
    try {
      await this.port.say(cleaned, { interruptible: this.services.config.speechInterruptible && !filler });
    } catch {
      throw new CallEnded();
    }
  }
}

const message = (role: Message['role'], text: string): Message => ({ role, text, toolCalls: [], toolResults: [] });
