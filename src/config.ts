import { hkdfSync, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { isE164, normalize } from './phone';

/** How long a verification code stays valid. Fixed in code: a longer window would weaken the check. */
export const CODE_TTL_MINUTES = 5;

export type LlmProvider = 'anthropic' | 'openai';
export type VoiceMode = 'connect' | 'serve';

export interface Config {
  sentApiKey: string;
  voiceAgentId: string;
  businessName: string;
  /** The number the call is transferred to when the agent cannot continue. */
  supportNumber: string;
  linkBaseUrl: string;
  /** How long the bill link in a text opens the bill, in minutes. */
  linkTtlMinutes: number;
  /** The address people reach this app at, with no path. Null when it is not set. LINK_BASE_URL defaults to its `/help` page. */
  publicBaseUrl: string | null;
  templates: { verificationCode: string; accountLink: string };
  /** The template variable names that carry the code. A template can name the same value more than once, for example for the SMS body and a copy button. */
  verificationParams: string[];
  limits: {
    maxCodesPerCall: number;
    maxCodesPerNumberPerHour: number;
    maxLinksPerCall: number;
    maxCodeAttempts: number;
    maxLinksPerNumberPerHour: number;
    maxLookupFailuresPerHour: number;
    codeTtlMinutes: number;
  };
  call: { maxTurns: number; maxCallSeconds: number; silenceSeconds: number };
  llm: { provider: LlmProvider; apiKey: string; model: string; baseUrl: string | null; timeoutSeconds: number };
  adminPassword: string;
  host: string;
  port: number;
  trustProxy: boolean | number | string;
  /** The SQLite file, used when DATABASE_URL is not set. */
  databasePath: string;
  /** A postgres:// or postgresql:// address. When set, the app stores its data in Postgres and DATABASE_PATH is ignored. */
  databaseUrl: string | null;
  /** The most connections one process holds to Postgres. Serverless functions keep it small. */
  databasePoolMax: number;
  /** A JSON file of customers that replaces the demo customers. Null seeds the demo customers. */
  customersFile: string | null;
  /** The same customers as a JSON string in the environment, for hosts with no file system. Never logged. Null when it is not set. */
  customersJson: string | null;
  sessionSecret: string;
  /** True when SESSION_SECRET was not set and a random one was made for this process. */
  sessionSecretGenerated: boolean;
  /** The Sent webhook signing secret. Empty when webhooks are not configured. */
  webhookSecret: string;
  codePepper: string;
  linkSecret: string;
  /** True when the caller may talk over the agent. Off by default: a speaker heard by the microphone would cut the agent off. */
  speechInterruptible: boolean;
  sandbox: boolean;
  /** `connect`: this app dials Sent. `serve`: Sent dials this app at `/voice/ws` for each call. */
  voiceMode: VoiceMode;
  /** The agent's signing secret. It checks the handshake in `serve` mode and is never logged. Empty when not set. */
  voiceSigningSecret: string;
  defaultCountryCode: string;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** A fixed salt for the key derivation. It is not a secret: it only keeps these keys apart from any other use of the same input. */
const DERIVATION_SALT = 'mid-call-messaging-key-derivation-v1';

/**
 * Derives a separate 256 bit key for one purpose from the session secret with HKDF, so no two uses share a key. The
 * result is hex. The same secret and label always give the same key.
 */
export function deriveSecret(base: string, label: string): string {
  return Buffer.from(hkdfSync('sha256', base, DERIVATION_SALT, `mid-call-messaging:${label}`, 32)).toString('hex');
}

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

const DEFAULT_MODELS: Record<LlmProvider, string> = { anthropic: 'claude-haiku-4-5', openai: 'gpt-4o-mini' };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const text = (name: string, fallback = '') => env[name]?.trim() || fallback;

  const required = (name: string, hint: string) => {
    const value = text(name);
    if (!value) problems.push(`${name} is not set. ${hint}`);
    return value;
  };

  const whole = (name: string, fallback: number, min: number, max: number, meaning: string) => {
    const raw = text(name);
    const value = raw === '' ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number between ${min} and ${max} (${meaning}), got "${raw}"`);
      return fallback;
    }
    return value;
  };

  const webAddress = (name: string, value: string) => {
    if (value && !/^https?:\/\/[^\s]+$/.test(value)) problems.push(`${name} must be a web address that starts with http:// or https://`);
    return value.replace(/\/+$/, '');
  };

  const defaultCountryCode = text('DEFAULT_COUNTRY_CODE', '+1');
  if (!/^\+[1-9]\d{0,2}$/.test(defaultCountryCode)) problems.push(`DEFAULT_COUNTRY_CODE must look like +1 or +44, got "${defaultCountryCode}"`);

  const sentApiKey = required('SENT_DM_API_KEY', 'Create a key at https://app.sent.dm/dashboard/api-keys');
  const voiceAgentId = required('SENT_VOICE_AGENT_ID', 'Run "npm run setup:agent" to create the voice agent and copy its id');

  const businessName = text('BUSINESS_NAME', 'Brightline Fiber');
  if (businessName.length > 40) problems.push('BUSINESS_NAME must be 40 characters or fewer so that it fits the text templates');

  const supportRaw = required('SUPPORT_LINE_NUMBER', 'It is the number the call is transferred to, in international format such as +14155550100');
  const supportNumber = supportRaw ? normalize(supportRaw, defaultCountryCode) : null;
  if (supportRaw && (!supportNumber || !isE164(supportNumber))) {
    problems.push(`SUPPORT_LINE_NUMBER must be a phone number in international format such as +14155550100, got "${supportRaw}"`);
  }

  let publicBaseUrl: string | null = null;
  const publicRaw = text('PUBLIC_BASE_URL');
  if (publicRaw) {
    try {
      const url = new URL(publicRaw);
      const loopback = isLoopbackHost(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) problems.push('PUBLIC_BASE_URL must start with https://, or with http:// for localhost or a loopback address');
      else if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) problems.push('PUBLIC_BASE_URL must be an address with no path, query or login, such as https://calls.example.org');
      else publicBaseUrl = `${url.protocol}//${url.host}`;
    } catch {
      problems.push('PUBLIC_BASE_URL must be a web address such as https://calls.example.org');
    }
  }
  const linkBaseUrl = webAddress('LINK_BASE_URL', text('LINK_BASE_URL', publicBaseUrl ? `${publicBaseUrl}/help` : 'https://help.brightline-fiber.example'));
  const linkTtlMinutes = whole('LINK_TTL_MINUTES', 30, 5, 1440, 'how long the bill link in a text stays valid, in minutes');

  const verificationParams = text('VERIFICATION_PARAM', 'code')
    .split(',')
    .map((name) => name.trim());
  if (verificationParams.length > 5) problems.push(`VERIFICATION_PARAM may list at most 5 template variable names, got ${verificationParams.length}`);
  for (const name of verificationParams) {
    if (!/^[A-Za-z0-9_]{1,40}$/.test(name)) problems.push(`VERIFICATION_PARAM must be a comma separated list of template variable names (letters, digits and underscores, 1 to 40 characters each), got "${name.slice(0, 40)}"`);
  }
  if (new Set(verificationParams).size !== verificationParams.length) problems.push('VERIFICATION_PARAM must not list the same name twice');

  const limits = {
    maxCodesPerCall: whole('MAX_CODES_PER_CALL', 3, 1, 10, 'the most codes texted during one call'),
    maxCodesPerNumberPerHour: whole('MAX_CODES_PER_NUMBER_PER_HOUR', 3, 1, 20, 'the most codes texted to one number in an hour'),
    maxLinksPerCall: whole('MAX_LINKS_PER_CALL', 3, 1, 10, 'the most links texted during one call'),
    maxCodeAttempts: whole('MAX_CODE_ATTEMPTS', 3, 1, 10, 'the wrong codes allowed before the call goes to support'),
    maxLinksPerNumberPerHour: whole('MAX_LINKS_PER_NUMBER_PER_HOUR', 6, 1, 50, 'the most links texted to one number in an hour'),
    maxLookupFailuresPerHour: whole('MAX_LOOKUP_FAILURES_PER_HOUR', 10, 1, 100, 'the most unmatched account numbers one caller number may try in an hour'),
    codeTtlMinutes: CODE_TTL_MINUTES,
  };
  const call = {
    maxTurns: whole('MAX_TURNS', 40, 4, 200, 'the most caller turns in one call'),
    maxCallSeconds: whole('MAX_CALL_SECONDS', 600, 30, 3600, 'the longest call, in seconds'),
    silenceSeconds: whole('SILENCE_SECONDS', 20, 5, 120, 'how long a caller may say nothing before the agent asks whether they are still there'),
  };

  const providerRaw = text('LLM_PROVIDER', 'anthropic').toLowerCase();
  const provider: LlmProvider = providerRaw === 'openai' ? 'openai' : 'anthropic';
  if (providerRaw !== 'anthropic' && providerRaw !== 'openai') problems.push(`LLM_PROVIDER must be anthropic or openai, got "${providerRaw}"`);
  const llmApiKey = required('LLM_API_KEY', 'It is the key for the language model provider named in LLM_PROVIDER');
  const llmBaseUrl = webAddress('LLM_BASE_URL', text('LLM_BASE_URL'));
  const llmTimeout = Number(text('LLM_TIMEOUT_SECONDS', '8'));
  if (!Number.isFinite(llmTimeout) || llmTimeout < 1 || llmTimeout > 60) problems.push(`LLM_TIMEOUT_SECONDS must be a number between 1 and 60, got "${text('LLM_TIMEOUT_SECONDS')}"`);

  const host = text('HTTP_HOST', '127.0.0.1');
  const port = Number(text('PORT', '8080'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT must be a number between 1 and 65535, got "${text('PORT')}"`);

  const loopback = isLoopbackHost(host);
  const adminPassword = env.ADMIN_PASSWORD ?? '';
  if (!loopback && adminPassword.length < 10) {
    problems.push(`ADMIN_PASSWORD must be at least 10 characters when HTTP_HOST is ${host}, because the dashboard is reachable from other machines`);
  }

  const sessionSecretRaw = env.SESSION_SECRET ?? '';
  if (sessionSecretRaw !== '' && sessionSecretRaw.length < 16) problems.push('SESSION_SECRET must be at least 16 characters long');
  if (sessionSecretRaw === '' && !loopback) problems.push('SESSION_SECRET is not set. It signs admin sessions and derives the code pepper, so it must survive a restart. Use a random value of at least 16 characters.');
  const sessionSecretGenerated = sessionSecretRaw === '';
  const sessionSecret = sessionSecretGenerated ? randomBytes(32).toString('hex') : sessionSecretRaw;

  const pepperRaw = env.CODE_PEPPER ?? '';
  if (pepperRaw !== '' && pepperRaw.length < 16) problems.push('CODE_PEPPER must be at least 16 characters long');

  const proxy = text('TRUST_PROXY');
  const trustProxy: boolean | number | string = proxy === '' || proxy === 'false' ? false : proxy === 'true' ? true : /^\d+$/.test(proxy) ? Number(proxy) : proxy;
  const databaseUrl = text('DATABASE_URL');
  if (databaseUrl) {
    let valid = /^postgres(ql)?:\/\/./.test(databaseUrl);
    try {
      if (valid) new URL(databaseUrl);
    } catch {
      valid = false;
    }
    if (!valid) problems.push('DATABASE_URL must be a Postgres address that starts with postgres:// or postgresql://');
  }
  const databasePoolMax = whole('DATABASE_POOL_MAX', 3, 1, 20, 'the most connections held to Postgres');
  if (text('CUSTOMERS_FILE') && text('CUSTOMERS_JSON')) problems.push('CUSTOMERS_FILE and CUSTOMERS_JSON are both set. Use only one of them.');

  const voiceModeRaw = text('VOICE_MODE', 'connect').toLowerCase();
  if (voiceModeRaw !== 'connect' && voiceModeRaw !== 'serve') problems.push(`VOICE_MODE must be connect or serve, got "${voiceModeRaw}"`);
  const voiceMode: VoiceMode = voiceModeRaw === 'serve' ? 'serve' : 'connect';
  const voiceSigningSecret = text('SENT_VOICE_SIGNING_SECRET');
  if (voiceMode === 'serve' && !voiceSigningSecret) {
    problems.push('SENT_VOICE_SIGNING_SECRET is not set. VOICE_MODE=serve needs it to check the handshake of each call. Run "npm run cli -- agent rotate-secret" to get one');
  } else if (voiceSigningSecret && !/^whsec_[A-Za-z0-9+/_-]{16,}={0,2}$/.test(voiceSigningSecret)) {
    problems.push('SENT_VOICE_SIGNING_SECRET must be the signing secret that Sent shows for the agent. It starts with whsec_');
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    sentApiKey,
    voiceAgentId,
    businessName,
    supportNumber: supportNumber as string,
    linkBaseUrl,
    linkTtlMinutes,
    publicBaseUrl,
    templates: { verificationCode: text('TEMPLATE_VERIFICATION_CODE', 'verification_code'), accountLink: text('TEMPLATE_ACCOUNT_LINK', 'account_link') },
    verificationParams,
    limits,
    call,
    llm: { provider, apiKey: llmApiKey, model: text('LLM_MODEL', DEFAULT_MODELS[provider]), baseUrl: llmBaseUrl || null, timeoutSeconds: llmTimeout },
    adminPassword,
    host,
    port,
    trustProxy,
    databasePath: text('DATABASE_PATH', 'data/app.db'),
    databaseUrl: databaseUrl || null,
    databasePoolMax,
    customersFile: text('CUSTOMERS_FILE') ? resolve(process.cwd(), text('CUSTOMERS_FILE')) : null,
    customersJson: text('CUSTOMERS_JSON') || null,
    sessionSecret,
    sessionSecretGenerated,
    webhookSecret: text('WEBHOOK_SECRET'),
    codePepper: pepperRaw || deriveSecret(sessionSecret, 'code-pepper'),
    linkSecret: deriveSecret(sessionSecret, 'link'),
    speechInterruptible: text('SPEECH_INTERRUPTIBLE') === 'true',
    sandbox: text('SENT_SANDBOX') === 'true',
    voiceMode,
    voiceSigningSecret,
    defaultCountryCode,
  };
}

/** Things that work but deserve a line in the startup log. Never includes a secret value. */
export function startupWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (!config.webhookSecret) warnings.push('WEBHOOK_SECRET is not set, so delivery status webhooks are refused. The app reads delivery status from Sent by polling instead.');
  if (!config.adminPassword) warnings.push('ADMIN_PASSWORD is empty. The dashboard is open to anyone who can reach this machine.');
  if (config.sessionSecretGenerated) warnings.push('SESSION_SECRET is not set. A random secret is used for this run, so codes sent before a restart cannot be checked after it.');
  if (config.sandbox) warnings.push('SENT_SANDBOX is on. Sent accepts texts but does not deliver them.');
  if (!isLoopbackHost(config.host) && config.trustProxy === false) warnings.push('HTTP_HOST is not loopback and TRUST_PROXY is off. Behind a proxy, set TRUST_PROXY so that client addresses and cookies are read correctly.');
  if (config.llm.provider === 'openai' && !config.llm.baseUrl) warnings.push('LLM_PROVIDER is openai without LLM_BASE_URL, so the OpenAI endpoint is used.');
  return warnings;
}
