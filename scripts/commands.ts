import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { type Config, ConfigError, loadConfig, type VoiceMode } from '../src/config';
import { type AgentInfo, type AgentSpec, SentAdmin, type TemplateFile, type TemplateInfo } from '../src/messenger';
import { openStore } from '../src/open-store';
import { MessengerError } from '../src/messenger-types';
import { isE164, maskPhone, normalize } from '../src/phone';
import { VOICE_PATH } from '../src/voice-server';
import { setEnvValue } from './env-file';

export interface CliContext {
  env: NodeJS.ProcessEnv;
  /** The repo folder: `templates/` is read from it and `.env` is written to it. */
  root: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const USAGE = `Usage:
  npm run cli -- agent create|show|update|delete|rotate-secret [--yes] [--websocket-url wss://HOST/voice/ws | --connect]
  npm run cli -- number list|bind <number>|unbind <number>
  npm run cli -- webhook register <https address>|test
  npm run cli -- templates [--replace-rejected]
  npm run cli -- doctor`;

/** The path the app serves the Sent webhook on. */
export const WEBHOOK_PATH = '/webhooks/sent';
const WEBHOOK_NAME = 'Mid-call messaging';
const WEBHOOK_EVENTS = ['message'];
const SANDBOX_NOTE = 'SENT_SANDBOX is true, so Sent only validated the request and changed nothing. Nothing was written to .env.';

/** The variables the CLI reads. `src/config.ts` holds the same names and fails on a missing one, which `agent create` cannot allow. */
interface Settings {
  apiKey: string;
  baseUrl: string | undefined;
  sandbox: boolean;
  agentId: string;
  agentName: string;
  supportNumber: string | null;
  supportRaw: string;
  maxCallSeconds: number;
  defaultCountry: string;
  templates: Record<string, string>;
  llmKey: string;
  webhookSecret: string;
  voiceMode: VoiceMode;
  signingSecret: string;
  /** PUBLIC_BASE_URL without a trailing slash, or null. */
  publicBaseUrl: string | null;
}

function readSettings(env: NodeJS.ProcessEnv): Settings {
  const get = (name: string, fallback = '') => env[name]?.trim() || fallback;
  const defaultCountry = get('DEFAULT_COUNTRY_CODE', '+1');
  const supportRaw = get('SUPPORT_LINE_NUMBER');
  const seconds = Number(get('MAX_CALL_SECONDS', '600'));
  return {
    apiKey: get('SENT_DM_API_KEY'),
    baseUrl: get('SENT_BASE_URL') || undefined,
    sandbox: get('SENT_SANDBOX') === 'true',
    agentId: get('SENT_VOICE_AGENT_ID'),
    agentName: get('AGENT_NAME', `${get('BUSINESS_NAME', 'Brightline Fiber')} call agent`),
    supportNumber: supportRaw ? normalize(supportRaw, defaultCountry) : null,
    supportRaw,
    maxCallSeconds: Number.isFinite(seconds) ? Math.min(14_400, Math.max(60, Math.trunc(seconds))) : 600,
    defaultCountry,
    templates: { verification_code: get('TEMPLATE_VERIFICATION_CODE', 'verification_code'), account_link: get('TEMPLATE_ACCOUNT_LINK', 'account_link') },
    llmKey: get('LLM_API_KEY'),
    webhookSecret: get('WEBHOOK_SECRET'),
    voiceMode: get('VOICE_MODE', 'connect').toLowerCase() === 'serve' ? 'serve' : 'connect',
    signingSecret: get('SENT_VOICE_SIGNING_SECRET'),
    publicBaseUrl: get('PUBLIC_BASE_URL').replace(/\/+$/, '') || null,
  };
}

function adminFor(settings: Settings): SentAdmin {
  return new SentAdmin({ apiKey: settings.apiKey, sandbox: settings.sandbox, ...(settings.baseUrl && { baseURL: settings.baseUrl }) });
}

function explain(err: unknown): string {
  if (err instanceof MessengerError) return err.code ? `${err.message} (${err.code})` : err.message;
  return err instanceof Error ? err.message : String(err);
}

const option = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const positional = (args: string[]): string[] => args.filter((arg) => !arg.startsWith('--'));

function agentSpec(settings: Settings, websocketUrl?: string | null): AgentSpec {
  return { name: settings.agentName, supportNumber: settings.supportNumber, maxCallSeconds: settings.maxCallSeconds, ...(websocketUrl !== undefined && { websocketUrl }) };
}

const PRIVATE_HOST = /^(localhost$|.*\.local$|.*\.internal$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0$|\[::1?\]$|\[f[cd][0-9a-f]{2}:)/i;

/** Sent dials a `wss://` address on a public host, with no login in it. */
function validateWebsocketUrl(raw: string): { url: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `The websocket address is not a web address: "${raw}". Use one such as wss://calls.example.org${VOICE_PATH}` };
  }
  if (url.protocol !== 'wss:') return { error: 'The websocket address must start with wss://, because Sent refuses an unencrypted address.' };
  if (url.username || url.password) return { error: 'The websocket address must not carry a login.' };
  if (raw.length > 2048) return { error: 'The websocket address must be at most 2048 characters.' };
  if (PRIVATE_HOST.test(url.hostname)) return { error: 'The websocket address must be on a public host. Sent refuses a private or loopback address.' };
  return { url: `${url.protocol}//${url.host}${url.pathname}${url.search}` };
}

function describeAgent(agent: AgentInfo): string[] {
  return [
    `Agent ${agent.name}`,
    `  id: ${agent.id}`,
    `  session type: ${agent.sessionType}`,
    `  voice: ${agent.voice ?? 'default'} (${agent.language ?? 'default'})`,
    `  tools: ${agent.tools.join(', ') || 'none'}`,
    `  transfer targets: ${agent.transferTargets.map(maskPhone).join(', ') || 'none'}`,
    `  fallback: ${agent.fallback ? maskPhone(agent.fallback) : 'none, a call the agent cannot take is hung up'}`,
    `  limits: ${agent.maxCallSeconds ?? '?'} seconds, ${agent.maxConcurrentCalls ?? '?'} calls at once`,
    `  connects: ${agent.websocketUrl ? `Sent dials ${agent.websocketUrl}` : 'this app connects in to Sent'}`,
  ];
}

async function currentAgent(settings: Settings, admin: SentAdmin): Promise<AgentInfo | undefined> {
  if (settings.agentId) return admin.getAgent(settings.agentId);
  return (await admin.listAgents()).find((agent) => agent.name === settings.agentName);
}

function envFile(ctx: CliContext): string {
  return join(ctx.root, '.env');
}

async function agentCommand(ctx: CliContext, settings: Settings, admin: SentAdmin, action: string, args: string[]): Promise<number> {
  if (action === 'create') {
    if (!settings.supportNumber) {
      ctx.err(
        settings.supportRaw
          ? `SUPPORT_LINE_NUMBER is not a phone number in international format: "${settings.supportRaw}". Use a number such as +14155550100.`
          : 'SUPPORT_LINE_NUMBER is not set. It is the number the agent transfers a call to, in international format such as +14155550100. Add it to .env first.',
      );
      return 1;
    }
    const wantedUrl = option(args, '--websocket-url');
    let websocketUrl: string | undefined;
    if (wantedUrl !== undefined) {
      const checked = validateWebsocketUrl(wantedUrl);
      if ('error' in checked) {
        ctx.err(checked.error);
        return 2;
      }
      websocketUrl = checked.url;
    } else if (settings.voiceMode === 'serve') {
      ctx.err('VOICE_MODE is serve, so Sent must connect to this app. Add --websocket-url wss://YOUR-HOST/voice/ws.');
      return 1;
    }
    const existing = await currentAgent(settings, admin);
    if (existing) {
      ctx.err(`An agent named ${existing.name} already exists (${existing.id}). Set SENT_VOICE_AGENT_ID=${existing.id} in .env, or run "agent update" to rewrite it from your settings.`);
      return 1;
    }
    const created = await admin.createAgent(agentSpec(settings, websocketUrl));
    for (const line of describeAgent(created)) ctx.out(line);
    if (settings.sandbox) {
      ctx.out(SANDBOX_NOTE);
      return 0;
    }
    setEnvValue(envFile(ctx), 'SENT_VOICE_AGENT_ID', created.id);
    ctx.out('The agent id was saved to .env as SENT_VOICE_AGENT_ID.');
    if (websocketUrl) {
      if (created.signingSecret) {
        setEnvValue(envFile(ctx), 'SENT_VOICE_SIGNING_SECRET', created.signingSecret);
        ctx.out('Sent shows the signing secret only once. It was saved to .env as SENT_VOICE_SIGNING_SECRET.');
      } else {
        ctx.out('Sent returned no signing secret. Run: npm run cli -- agent rotate-secret');
      }
      ctx.out('Set VOICE_MODE=serve in .env, and deploy this app at that address with the same secret.');
      if (new URL(websocketUrl).pathname !== VOICE_PATH) ctx.out(`Note: this app serves ${VOICE_PATH}, and the address ends in ${new URL(websocketUrl).pathname}.`);
    } else {
      ctx.out('This app connects in to Sent with the API key, so the agent needs no signing secret and no public address.');
    }
    ctx.out('Next: npm run cli -- number bind <your voice number>');
    return 0;
  }

  const agent = await currentAgent(settings, admin);
  if (!agent) {
    ctx.err('There is no voice agent yet. Run: npm run cli -- agent create');
    return 1;
  }
  if (action === 'show') {
    for (const line of describeAgent(agent)) ctx.out(line);
    const bound = (await admin.voiceNumbers()).filter((number) => number.agentId === agent.id);
    ctx.out(`  numbers: ${bound.map((number) => `${maskPhone(number.number)} (${number.routesTo ?? 'unknown'})`).join(', ') || 'none bound'}`);
    return 0;
  }
  if (action === 'update') {
    const wanted = option(args, '--websocket-url');
    if (wanted !== undefined && args.includes('--connect')) {
      ctx.err('Use --websocket-url so that Sent connects to this app, or --connect so that this app connects to Sent, not both.');
      return 2;
    }
    // Without a flag, the mode in the environment decides: connect clears the address, serve keeps it.
    let websocketUrl: string | null | undefined = args.includes('--connect') || settings.voiceMode === 'connect' ? null : undefined;
    if (wanted !== undefined) {
      const checked = validateWebsocketUrl(wanted);
      if ('error' in checked) {
        ctx.err(checked.error);
        return 2;
      }
      websocketUrl = checked.url;
    }
    const updated = await admin.updateAgent(agent.id, agentSpec(settings, websocketUrl));
    for (const line of describeAgent(updated)) ctx.out(line);
    ctx.out(settings.sandbox ? SANDBOX_NOTE : 'Calls that start from now on use the new settings.');
    if (typeof websocketUrl === 'string' && !settings.signingSecret) ctx.out('SENT_VOICE_SIGNING_SECRET is not set. Run: npm run cli -- agent rotate-secret');
    if (websocketUrl === null) ctx.out('The agent now waits for this app to connect in. Set VOICE_MODE=connect.');
    return 0;
  }
  if (action === 'rotate-secret') {
    if (settings.sandbox) {
      ctx.err('rotate-secret has no sandbox mode.');
      return 1;
    }
    setEnvValue(envFile(ctx), 'SENT_VOICE_SIGNING_SECRET', await admin.rotateAgentSecret(agent.id));
    ctx.out('The new signing secret was saved to .env as SENT_VOICE_SIGNING_SECRET. Sent shows it only once.');
    ctx.out('An agent that connects in to Sent does not use it. With VOICE_MODE=serve, deploy the app with the new secret, because the old one stopped signing at once.');
    return 0;
  }
  if (action === 'delete') {
    if (!args.includes('--yes')) {
      ctx.err(`This deletes the agent ${agent.name} (${agent.id}). Run the command again with --yes to confirm.`);
      return 1;
    }
    try {
      await admin.deleteAgent(agent.id);
    } catch (err) {
      ctx.err(`${explain(err)}\nUnbind each number first: npm run cli -- number unbind <number>`);
      return 1;
    }
    ctx.out(`Deleted the agent ${agent.name}. Remove SENT_VOICE_AGENT_ID from .env.`);
    return 0;
  }
  ctx.err(USAGE);
  return 2;
}

async function numberCommand(ctx: CliContext, settings: Settings, admin: SentAdmin, action: string, args: string[]): Promise<number> {
  if (action === 'list') {
    const numbers = await admin.voiceNumbers();
    if (numbers.length === 0) {
      ctx.out('No number has calls turned on. Sent must enable phone calls for the account (support@sent.dm).');
      return 0;
    }
    for (const item of numbers) ctx.out(`${maskPhone(item.number)}  ${item.status}  routes to ${item.routesTo ?? 'unknown'}, agent ${item.agentId ?? 'none'}`);
    return 0;
  }
  const number = normalize(positional(args)[0], settings.defaultCountry);
  if (!number || !isE164(number)) {
    ctx.err('Give the number in international format, for example: npm run cli -- number bind +14155550100');
    return 2;
  }
  if (action === 'unbind') {
    const result = await admin.unbindNumber(number);
    ctx.out(`${maskPhone(result.number)} no longer sends its calls to an agent. It now routes to ${result.routesTo ?? 'nobody'}.`);
    return 0;
  }
  const agent = await currentAgent(settings, admin);
  if (!agent) {
    ctx.err('There is no voice agent yet. Run: npm run cli -- agent create');
    return 1;
  }
  const result = await admin.bindNumber(number, agent.id);
  ctx.out(`${maskPhone(result.number)} now sends its calls to ${agent.name}. Sent reads routes_to as ${result.routesTo ?? 'unknown'}.`);
  ctx.out('Calls follow the change within about an hour. Run doctor to see when routes_to settles to agent.');
  return 0;
}

async function webhookCommand(ctx: CliContext, settings: Settings, admin: SentAdmin, action: string, args: string[]): Promise<number> {
  const hooks = await admin.listWebhooks();
  if (action === 'register') {
    const address = (positional(args)[0] ?? '').replace(/\/+$/, '');
    if (!address.startsWith('https://')) {
      ctx.err('Give the public https address of this app, for example: npm run cli -- webhook register https://calls.example.org');
      return 2;
    }
    const endpoint = address.endsWith(WEBHOOK_PATH) ? address : `${address}${WEBHOOK_PATH}`;
    const same = hooks.find((hook) => hook.endpointUrl.replace(/\/+$/, '') === endpoint);
    if (same) {
      ctx.err(`A webhook for ${endpoint} already exists (${same.id}). Sent shows its signing secret only once, so delete that webhook in the Sent dashboard and register it again.`);
      return 1;
    }
    const { webhook, secret } = await admin.createWebhook({ name: WEBHOOK_NAME, url: endpoint, eventTypes: WEBHOOK_EVENTS });
    ctx.out(`Webhook registered for ${WEBHOOK_EVENTS.join(', ')} events: ${webhook.endpointUrl}`);
    if (settings.sandbox) {
      ctx.out(SANDBOX_NOTE);
      return 0;
    }
    setEnvValue(envFile(ctx), 'WEBHOOK_SECRET', secret);
    ctx.out('The signing secret was saved to .env as WEBHOOK_SECRET. Restart the app so that it reads it.');
    return 0;
  }
  if (action === 'test') {
    const ours = hooks.find((hook) => hook.active && hook.endpointUrl.replace(/\/+$/, '').endsWith(WEBHOOK_PATH));
    if (!ours) {
      ctx.err('No active webhook for this app exists. Run: npm run cli -- webhook register <https address>');
      return 1;
    }
    const event = option(args, '--event') ?? 'message.delivered';
    const result = await admin.testWebhook(ours.id, event);
    ctx.out(`${result.ok ? 'Sent delivered' : 'Sent could not deliver'} a test ${event} event to ${ours.endpointUrl}. ${result.message}`.trim());
    return result.ok ? 0 : 1;
  }
  ctx.err(USAGE);
  return 2;
}

// ---------------------------------------------------------------------------------------------
// Templates

const CATEGORIES = ['UTILITY', 'AUTHENTICATION', 'MARKETING'] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function readTemplateFiles(root: string): TemplateFile[] {
  const dir = join(root, 'templates');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((fileName) => {
      const raw: unknown = JSON.parse(readFileSync(join(dir, fileName), 'utf8'));
      const category = isRecord(raw) ? CATEGORIES.find((candidate) => candidate === raw.category) : undefined;
      if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.language !== 'string' || !category || !isRecord(raw.definition) || !isRecord(raw.definition.body)) {
        throw new Error(`templates/${fileName} is not a template definition: it needs name, category, language and definition.body`);
      }
      // The shape was checked above; Sent validates the rest when the template is created.
      return { name: raw.name, category, language: raw.language, definition: raw.definition as unknown as TemplateFile['definition'] };
    });
}

/** The copy that decides the template's state: an approved one, else a pending one, else the newest. */
function bestCopy(copies: TemplateInfo[]): TemplateInfo {
  const newest = [...copies].sort((a, b) => b.createdAt - a.createdAt);
  return newest.find((copy) => copy.status === 'APPROVED') ?? newest.find((copy) => copy.status === 'PENDING') ?? (newest[0] as TemplateInfo);
}

async function submit(ctx: CliContext, admin: SentAdmin, id: string, file: TemplateFile): Promise<{ status: string; refused: boolean }> {
  try {
    const submitted = await admin.submitTemplate(id, file);
    return { status: submitted.status, refused: false };
  } catch (err) {
    ctx.out(`${file.name}: saved as a draft, but Sent refused to submit it for review: ${explain(err)}`);
    if (file.category === 'AUTHENTICATION') {
      ctx.out('  Sent has refused AUTHENTICATION submissions through the API without saying why. Submit the draft from the Sent dashboard,');
      ctx.out('  or set TEMPLATE_VERIFICATION_CODE to the name of an approved one time code template on the account. That template needs one text variable, named as VERIFICATION_PARAM says.');
    }
    return { status: 'DRAFT', refused: true };
  }
}

async function templatesCommand(ctx: CliContext, settings: Settings, admin: SentAdmin, args: string[]): Promise<number> {
  let failed = false;
  const summary: string[] = [];
  for (const file of readTemplateFiles(ctx.root)) {
    // The app sends under the name in the environment, so that is the name to create.
    const name = settings.templates[file.name] ?? file.name;
    const wanted: TemplateFile = { ...file, name };
    const copies = await admin.findTemplates(name);
    let status: string;
    if (copies.length === 0) {
      const created = await admin.createTemplate(wanted);
      ctx.out(`${name}: created as a draft`);
      const result = await submit(ctx, admin, created.id, wanted);
      failed ||= result.refused;
      status = result.status;
      if (!result.refused) ctx.out(`${name}: submitted for review, status ${status.toLowerCase()}`);
    } else {
      const copy = bestCopy(copies);
      status = copy.status;
      if (copies.length > 1) ctx.out(`${name}: ${copies.length} copies exist on the account. Delete the extra ones in the Sent dashboard.`);
      if (status === 'DRAFT') {
        const result = await submit(ctx, admin, copy.id, wanted);
        failed ||= result.refused;
        status = result.status;
        if (!result.refused) ctx.out(`${name}: was a draft, submitted for review, status ${status.toLowerCase()}`);
      } else if (status === 'REJECTED' && args.includes('--replace-rejected')) {
        await admin.deleteTemplate(copy.id);
        const created = await admin.createTemplate(wanted);
        const result = await submit(ctx, admin, created.id, wanted);
        failed ||= result.refused;
        status = result.status;
        if (!result.refused) ctx.out(`${name}: the rejected copy was replaced and submitted for review, status ${status.toLowerCase()}`);
      } else if (status === 'APPROVED' || status === 'PENDING') {
        ctx.out(`${name}: already exists with status ${status.toLowerCase()}, skipped`);
      } else {
        failed = true;
        ctx.out(
          status === 'REJECTED'
            ? `${name}: Sent rejected it. Fix templates/${file.name}.json and run again with --replace-rejected, or choose another name in the environment.`
            : `${name}: status is ${status.toLowerCase()}, which only Sent can change. Create a template under another name and set it in the environment.`,
        );
      }
    }
    summary.push(`${name}: ${status.toLowerCase()}`);
  }
  ctx.out(settings.sandbox ? SANDBOX_NOTE : 'Sent reviews each new template before it can be used. Until a template is approved, Sent blocks the text that uses it.');
  return failed ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Doctor

type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

const check = (id: string, label: string, status: CheckStatus, detail: string, fix?: string): Check => ({ id, label, status, detail, ...(fix && { fix }) });

/** Opens the database the settings name, to show that it answers. The address of a Postgres database holds a password, so only its host is shown. */
async function databaseCheck(ctx: CliContext, config: Config): Promise<Check> {
  const url = config.databaseUrl;
  const path = config.databasePath === ':memory:' || isAbsolute(config.databasePath) ? config.databasePath : join(ctx.root, config.databasePath);
  const label = url ? `Postgres on ${new URL(url).hostname || 'localhost'}` : `SQLite file ${path}`;
  try {
    const store = await openStore({ ...config, databasePath: path });
    await store.close();
    return check('database', 'Database', 'ok', `${label} opened.`);
  } catch (err) {
    return check('database', 'Database', 'fail', `${label} did not open: ${url ? 'the connection failed' : explain(err)}.`, url ? 'Check DATABASE_URL and that the database accepts connections.' : 'Check DATABASE_PATH and that its folder can be written.');
  }
}

async function doctorChecks(ctx: CliContext, settings: Settings): Promise<Check[]> {
  const checks: Check[] = [];
  const push = (entry: Check) => checks.push(entry);

  // Configuration first: it reads every variable the app needs and names each problem.
  let config: Config | undefined;
  try {
    config = loadConfig(ctx.env);
    push(check('config', 'Configuration', 'ok', 'Every setting is present and valid.'));
    push(await databaseCheck(ctx, config));
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    push(check('config', 'Configuration', 'fail', `${err.problems.length} problem(s):\n          ${err.problems.join('\n          ')}`, 'Fix the settings above in .env, then run doctor again.'));
  }

  if (!settings.apiKey) {
    push(check('sent_key', 'Sent API key', 'fail', 'SENT_DM_API_KEY is not set.', 'Create a key at https://app.sent.dm/dashboard/api-keys and add it to .env as SENT_DM_API_KEY.'));
    for (const [id, label] of [['voice_agent', 'Voice agent'], ['number', 'Number routes to the agent'], ['templates', 'Text templates'], ['webhook', 'Webhook']]) {
      push(check(id as string, label as string, 'skipped', 'Not checked because there is no API key.'));
    }
  } else {
    const admin = adminFor(settings);
    try {
      push(check('sent_key', 'Sent API key', 'ok', `Connected to ${await admin.accountName()}.`));
    } catch (err) {
      push(check('sent_key', 'Sent API key', 'fail', explain(err), 'Check SENT_DM_API_KEY, and SENT_BASE_URL when it is set.'));
      for (const [id, label] of [['voice_agent', 'Voice agent'], ['number', 'Number routes to the agent'], ['templates', 'Text templates'], ['webhook', 'Webhook']]) {
        push(check(id as string, label as string, 'skipped', 'Not checked because Sent could not be reached.'));
      }
      return finishChecks(checks, settings, config);
    }

    const agentId = config?.voiceAgentId ?? settings.agentId;
    const mode = config?.voiceMode ?? settings.voiceMode;
    let agent: AgentInfo | undefined;
    try {
      agent = agentId ? await admin.getAgent(agentId) : (await admin.listAgents()).find((candidate) => candidate.name === settings.agentName);
    } catch (err) {
      push(check('voice_agent', 'Voice agent', 'fail', explain(err), 'Run doctor again once Sent answers.'));
    }
    if (!checks.some((entry) => entry.id === 'voice_agent')) push(agentCheck(settings, agentId, agent, mode));
    if (mode === 'serve') for (const entry of await serveChecks(settings, agent, config?.publicBaseUrl ?? settings.publicBaseUrl)) push(entry);

    try {
      push(numberCheck(await admin.voiceNumbers(), agent));
    } catch (err) {
      push(check('number', 'Number routes to the agent', 'fail', explain(err), 'Sent must enable phone calls for the account (support@sent.dm).'));
    }

    try {
      for (const [file, name] of Object.entries(settings.templates)) push(templateCheck(file, name, await admin.findTemplates(name)));
    } catch (err) {
      push(check('templates', 'Text templates', 'fail', explain(err), 'Run doctor again once Sent answers.'));
    }

    try {
      const hook = (await admin.listWebhooks()).find((candidate) => candidate.active && candidate.endpointUrl.replace(/\/+$/, '').endsWith(WEBHOOK_PATH));
      if (!hook) push(check('webhook', 'Webhook', 'warn', 'No active webhook for this app exists. The app still reads delivery status from Sent by polling, and a webhook only makes updates faster.', 'Run: npm run cli -- webhook register <https address>'));
      else if (!settings.webhookSecret) push(check('webhook', 'Webhook', 'warn', `The webhook ${hook.endpointUrl} exists, but WEBHOOK_SECRET is not set, so the app refuses its events.`, 'Sent shows the secret once at registration. Delete the webhook in the dashboard and register it again.'));
      else push(check('webhook', 'Webhook', 'ok', `Sent posts message events to ${hook.endpointUrl}.`));
    } catch (err) {
      push(check('webhook', 'Webhook', 'warn', explain(err), 'Run doctor again once Sent answers.'));
    }
  }
  return finishChecks(checks, settings, config);
}

function finishChecks(checks: Check[], settings: Settings, config: Config | undefined): Check[] {
  checks.push(
    settings.llmKey
      ? check('llm', 'Language model key', 'ok', 'LLM_API_KEY is set.')
      : check('llm', 'Language model key', 'fail', 'LLM_API_KEY is not set, so the agent cannot answer a caller.', 'Set LLM_API_KEY to a key for the provider named in LLM_PROVIDER.'),
  );
  if (!config) return checks;
  const notes: string[] = [];
  const fixes: string[] = [];
  if (!config.linkBaseUrl.startsWith('https://')) {
    notes.push('LINK_BASE_URL is not https, so a caller who taps the texted link gets a warning');
    fixes.push('Set LINK_BASE_URL to the public https address of the page the links open.');
  }
  if (config.sandbox) {
    notes.push('SENT_SANDBOX is on, so Sent accepts texts and delivers none');
    fixes.push('Set SENT_SANDBOX=false before a real call.');
  }
  checks.push(notes.length > 0 ? check('sanity', 'Settings sanity', 'warn', `${notes.join('; ')}.`, fixes.join(' ')) : check('sanity', 'Settings sanity', 'ok', 'Links are https and texts are delivered.'));
  return checks;
}

function agentCheck(settings: Settings, agentId: string, agent: AgentInfo | undefined, mode: VoiceMode): Check {
  const label = 'Voice agent';
  if (!agent) {
    return agentId
      ? check('voice_agent', label, 'fail', `The voice agent ${agentId} does not exist on this Sent account.`, 'Run: npm run cli -- agent create, then save the new id as SENT_VOICE_AGENT_ID.')
      : check('voice_agent', label, 'fail', `No voice agent named ${settings.agentName} exists on this Sent account.`, 'Run: npm run cli -- agent create');
  }
  const problems: string[] = [];
  let fix = 'Run: npm run cli -- agent update';
  if (agent.sessionType !== 'text') problems.push(`it is a ${agent.sessionType || 'unknown'} agent and this app needs a text agent`);
  if (mode === 'connect' && agent.websocketUrl) {
    problems.push('it has a websocket_url, so Sent dials that address and never waits for this app to connect in');
    fix = 'Run: npm run cli -- agent update --connect, or set VOICE_MODE=serve to let Sent connect to this app';
  }
  if (mode === 'serve') {
    const checked = agent.websocketUrl ? validateWebsocketUrl(agent.websocketUrl) : { error: 'it has no websocket_url, so Sent never connects to this app' };
    if ('error' in checked) {
      problems.push(checked.error);
      fix = 'Run: npm run cli -- agent update --websocket-url wss://YOUR-HOST/voice/ws, or set VOICE_MODE=connect';
    } else if (new URL(checked.url).pathname !== VOICE_PATH) {
      problems.push(`its websocket_url ends in ${new URL(checked.url).pathname}, and this app serves ${VOICE_PATH}`);
      fix = `Run: npm run cli -- agent update --websocket-url wss://${new URL(checked.url).host}${VOICE_PATH}`;
    }
  }
  if (!agent.tools.includes('hangup')) problems.push('it may not hang up');
  if (!agent.tools.includes('transfer')) problems.push('it may not transfer a call');
  if (settings.supportNumber && !agent.transferTargets.includes(settings.supportNumber)) problems.push(`it cannot transfer to ${maskPhone(settings.supportNumber)}, the support line`);
  if (problems.length > 0) return check('voice_agent', label, 'fail', `The agent ${agent.name} is set up wrongly: ${problems.join('; ')}.`, fix);
  if (!agentId) return check('voice_agent', label, 'warn', `The agent ${agent.name} exists, but SENT_VOICE_AGENT_ID is not set.`, `Set SENT_VOICE_AGENT_ID=${agent.id} in .env and restart the app.`);
  const how = mode === 'serve' ? 'that Sent connects to for each call' : 'that this app connects to';
  return check('voice_agent', label, 'ok', `The agent ${agent.name} is a text agent ${how}, and it may transfer to the support line.`);
}

/** The checks that only matter when Sent connects in: the signing secret, and whether the address answers. */
async function serveChecks(settings: Settings, agent: AgentInfo | undefined, base: string | null): Promise<Check[]> {
  const checks: Check[] = [
    settings.signingSecret
      ? check('voice_secret', 'Signing secret', 'ok', 'SENT_VOICE_SIGNING_SECRET is set.')
      : check('voice_secret', 'Signing secret', 'fail', 'SENT_VOICE_SIGNING_SECRET is not set, so this app refuses every connection that Sent opens.', 'Run: npm run cli -- agent rotate-secret, then deploy the app with the new secret.'),
  ];
  if (!base) {
    checks.push(check('voice_endpoint', 'Voice endpoint', 'warn', 'PUBLIC_BASE_URL is not set, so doctor cannot ask the app whether it answers.', 'Set PUBLIC_BASE_URL to the public https address of this app.'));
    return checks;
  }
  try {
    const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5_000) });
    checks.push(
      response.ok
        ? check('voice_endpoint', 'Voice endpoint', 'ok', `${new URL(base).host} answers GET /healthz.`)
        : check('voice_endpoint', 'Voice endpoint', 'fail', `GET ${base}/healthz answered ${response.status}.`, 'Check that the app is deployed and running at PUBLIC_BASE_URL.'),
    );
  } catch {
    checks.push(check('voice_endpoint', 'Voice endpoint', 'fail', `${new URL(base).host} did not answer GET /healthz.`, 'Check that the app is deployed and running at PUBLIC_BASE_URL.'));
  }
  const wsHost = agent?.websocketUrl ? new URL(agent.websocketUrl).host : null;
  if (wsHost && wsHost !== new URL(base).host) {
    checks.push(check('voice_host', 'Voice address', 'warn', `The agent connects to ${wsHost}, but PUBLIC_BASE_URL is ${new URL(base).host}.`, `Run: npm run cli -- agent update --websocket-url wss://${new URL(base).host}${VOICE_PATH}`));
  }
  return checks;
}

function numberCheck(numbers: Array<{ number: string; agentId: string | null; routesTo: string | null }>, agent: AgentInfo | undefined): Check {
  const label = 'Number routes to the agent';
  if (!agent) return check('number', label, 'skipped', 'Not checked because there is no voice agent yet.');
  if (numbers.length === 0) return check('number', label, 'fail', 'No number has calls turned on.', 'Sent must enable phone calls for the account (support@sent.dm), then run: npm run cli -- number bind <number>');
  const bound = numbers.filter((number) => number.agentId === agent.id);
  if (bound.length === 0) return check('number', label, 'fail', `None of the ${numbers.length} voice number(s) sends calls to ${agent.name}.`, 'Run: npm run cli -- number bind <number>');
  const settled = bound.filter((number) => number.routesTo === 'agent');
  if (settled.length === 0) return check('number', label, 'warn', `${bound.map((number) => maskPhone(number.number)).join(', ')} is still moving to the agent (${bound[0]?.routesTo ?? 'unknown'}). Sent applies the change within about an hour.`, 'Run doctor again later.');
  return check('number', label, 'ok', `${settled.map((number) => maskPhone(number.number)).join(', ')} routes to the agent.`);
}

function templateCheck(file: string, name: string, copies: TemplateInfo[]): Check {
  const label = `Template ${name}`;
  const id = `template_${file}`;
  if (copies.length === 0) return check(id, label, 'fail', 'The template does not exist on this account.', 'Run: npm run cli -- templates');
  const copy = bestCopy(copies);
  if (copy.status === 'APPROVED') return check(id, label, 'ok', 'Approved.');
  if (copy.status === 'PENDING') return check(id, label, 'fail', 'Sent is still reviewing it, and Sent blocks the text until it is approved.', 'Wait for the approval, then run doctor again.');
  if (copy.status === 'DRAFT') return check(id, label, 'fail', 'It is a draft that was never submitted for review.', 'Run: npm run cli -- templates');
  return check(id, label, 'fail', `Its status is ${copy.status.toLowerCase()}.`, 'Run: npm run cli -- templates --replace-rejected, or set another template name in the environment.');
}

async function doctorCommand(ctx: CliContext, settings: Settings): Promise<number> {
  const checks = await doctorChecks(ctx, settings);
  for (const entry of checks) {
    ctx.out(`${entry.status.toUpperCase().padEnd(8)}${entry.label}: ${entry.detail}`);
    if (entry.fix && entry.status !== 'ok' && entry.status !== 'skipped') ctx.out(`        Fix: ${entry.fix}`);
  }
  const failed = checks.filter((entry) => entry.status === 'fail').length;
  const warned = checks.filter((entry) => entry.status === 'warn').length;
  ctx.out('');
  ctx.out(failed > 0 ? `${failed} check(s) failed.` : warned > 0 ? 'Ready, with warnings.' : 'Ready for calls.');
  return failed > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------

export async function runCli(argv: string[], ctx: CliContext): Promise<number> {
  const [command, ...rest] = argv;
  const settings = readSettings(ctx.env);
  const known = ['agent', 'number', 'webhook', 'templates', 'doctor'];
  if (!command || !known.includes(command)) {
    ctx.err(USAGE);
    return 2;
  }
  try {
    if (command === 'doctor') return await doctorCommand(ctx, settings);
    if (!settings.apiKey) {
      ctx.err('SENT_DM_API_KEY is not set. Add it to .env first.');
      return 1;
    }
    const admin = adminFor(settings);
    const [action = '', ...args] = rest;
    if (command === 'templates') return await templatesCommand(ctx, settings, admin, rest);
    if (command === 'agent') return await agentCommand(ctx, settings, admin, action, args);
    if (command === 'number') return await numberCommand(ctx, settings, admin, action, args);
    return await webhookCommand(ctx, settings, admin, action, args);
  } catch (err) {
    ctx.err(explain(err));
    return 1;
  }
}
