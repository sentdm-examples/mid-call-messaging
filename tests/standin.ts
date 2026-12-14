/** Helpers for the tests that talk to the mock Sent in `scripts/mock-sent.ts`. */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type Logger, type Session, type SessionEnd, type UserSaid } from '@sentdm/voice-agents';
import { type MockSent, type MockSentOptions, startMockSent } from '../scripts/mock-sent';
import { runCli } from '../scripts/commands';
import { SentAdmin, SentMessenger, type SentOptions, type TemplateFile } from '../src/messenger';

export const ROOT = join(import.meta.dirname, '..');
export const CALLER = '+14155550142';
export const SUPPORT = '+14155550177';
export const VOICE_NUMBER = '+14155550199';

export const startMock = (options: MockSentOptions = {}): Promise<MockSent> => startMockSent(options);

export const messengerFor = (mock: MockSent, extra: Partial<SentOptions> = {}): SentMessenger =>
  new SentMessenger({ apiKey: mock.apiKey, baseURL: mock.restUrl, ...extra });

export const adminFor = (mock: MockSent, extra: Partial<SentOptions> = {}): SentAdmin =>
  new SentAdmin({ apiKey: mock.apiKey, baseURL: mock.restUrl, ...extra });

/** The template files of the repo, as the CLI reads them. */
export function templateFiles(): TemplateFile[] {
  const dir = join(ROOT, 'templates');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as TemplateFile);
}

/** Creates the two real templates on the mock and approves them, as a finished review would. */
export async function approveTemplates(mock: MockSent): Promise<void> {
  const admin = adminFor(mock);
  for (const file of templateFiles()) {
    await admin.createTemplate(file);
    mock.setTemplateStatus(file.name, 'APPROVED');
  }
}

export const silentLogger = (problems: string[] = []): Logger => ({
  info: () => undefined,
  warn: () => undefined,
  error: (message) => {
    problems.push(message);
  },
});

export interface Handlers {
  onStart?: (session: Session) => Promise<void> | void;
  onSaid?: (session: Session, said: UserSaid) => Promise<void> | void;
}

class TestAgent extends Agent {
  readonly ends: SessionEnd[] = [];
  private readonly ended = Promise.withResolvers<SessionEnd>();
  /** Settles when the first session ends. */
  readonly firstEnd: Promise<SessionEnd> = this.ended.promise;

  constructor(
    options: ConstructorParameters<typeof Agent>[0],
    private readonly handlers: Handlers,
  ) {
    super(options);
  }

  override async onSessionStart(session: Session): Promise<void> {
    await this.handlers.onStart?.(session);
  }

  override async onUserSaid(session: Session, said: UserSaid): Promise<void> {
    await this.handlers.onSaid?.(session, said);
  }

  override async onSessionEnd(_session: Session, end: SessionEnd): Promise<void> {
    this.ends.push(end);
    this.ended.resolve(end);
  }
}

export interface RunningAgent {
  agent: TestAgent;
  /** Errors that the SDK logged, for example a handler that threw. */
  problems: string[];
  stop(): Promise<void>;
}

/** Connects an agent built on `@sentdm/voice-agents` to the mock and waits until the mock sees it. */
export async function runAgent(mock: MockSent, agentId: string, handlers: Handlers): Promise<RunningAgent> {
  const problems: string[] = [];
  const agent = new TestAgent({ apiKey: mock.apiKey, agentId, url: mock.wsUrl, logger: silentLogger(problems) }, handlers);
  const running = agent.run();
  running.catch(() => undefined);
  await mock.waitForAgent(agentId);
  return {
    agent,
    problems,
    stop: async () => {
      agent.stop();
      await running;
    },
  };
}

export interface CliRun {
  code: number;
  out: string;
  err: string;
  /** The folder the CLI treats as the repo, with a copy of `templates/` and its own `.env`. */
  root: string;
}

/** A scratch repo folder for the CLI: the templates are copied, so that `.env` writes never touch the real repo. */
export function scratchRoot(): { root: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), 'mid-call-cli-'));
  cpSync(join(ROOT, 'templates'), join(root, 'templates'), { recursive: true });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function cliEnv(mock: MockSent, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { SENT_DM_API_KEY: mock.apiKey, SENT_BASE_URL: mock.restUrl, SUPPORT_LINE_NUMBER: SUPPORT, LLM_API_KEY: 'test-llm-key', ...extra };
}

export async function cli(root: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { env, root, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join('\n'), err: err.join('\n'), root };
}

/** Reads one value from the `.env` file that the CLI wrote. */
export function envValue(root: string, key: string): string | undefined {
  const line = readFileSync(join(root, '.env'), 'utf8')
    .split('\n')
    .find((candidate) => candidate.startsWith(`${key}=`));
  return line?.slice(key.length + 1);
}
