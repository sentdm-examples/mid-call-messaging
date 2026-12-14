import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { deriveSecret, isLoopbackHost } from './config';

export const SESSION_COOKIE = 'mcm_admin_session';
export const SESSION_SECONDS = 12 * 60 * 60;
export const MAX_LOGIN_FAILURES = 5;
export const LOGIN_WINDOW_MS = 5 * 60_000;
const MAX_EXPIRY_DIGITS = 12;
const MAX_TRACKED_KEYS = 10_000;

export type TrustProxy = boolean | number | string;

/**
 * How many proxy hops to believe: `true` is one, a whole number is that many, `false` is none. Any other value is an
 * error, because guessing the number of hops would let a client choose the address that the lockout counts.
 */
export function proxyHops(trust: TrustProxy): number {
  if (trust === false) return 0;
  if (trust === true) return 1;
  if (typeof trust === 'number' && Number.isInteger(trust) && trust >= 0) return trust;
  throw new Error(`TRUST_PROXY must be true, false or a whole number of proxy hops, got "${String(trust)}".`);
}

/**
 * The address of the client. Without a trusted proxy it is the address of the socket. With one, it is the entry of
 * X-Forwarded-For that the nearest trusted hop added, counted from the right, so a client cannot choose its own.
 */
export function clientAddress(headers: Headers, remoteAddress: string | undefined, trust: TrustProxy): string {
  const hops = proxyHops(trust);
  const forwarded = hops > 0 ? headers.get('x-forwarded-for') : null;
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const chosen = parts[Math.max(0, parts.length - hops)];
    if (chosen) return chosen;
  }
  return remoteAddress || 'unknown';
}

export interface Origin {
  protocol: string;
  /** Host and port, lower case, as the browser addressed it. */
  host: string;
}

/** The address the client used, read from the Host header and the proxy headers when a proxy is trusted. */
export function requestOrigin(request: Request, trust: TrustProxy): Origin {
  const url = new URL(request.url);
  const trusted = proxyHops(trust) > 0;
  const forwardedProto = trusted ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() : undefined;
  const forwardedHost = trusted ? request.headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase() : undefined;
  return {
    protocol: forwardedProto === 'https' || forwardedProto === 'http' ? `${forwardedProto}:` : url.protocol,
    host: forwardedHost || (request.headers.get('host') ?? url.host).toLowerCase(),
  };
}

/** The host name of a Host value without its port. An IPv6 address keeps its brackets. */
export function hostName(host: string): string {
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : (host.split(':')[0] ?? host);
}

/** True when the request was addressed to a loopback name such as localhost or 127.0.0.1. */
export function isLoopbackRequest(request: Request, trust: TrustProxy): boolean {
  return isLoopbackHost(hostName(requestOrigin(request, trust).host));
}

/** True when the connection is over TLS, or is not plain http to a loopback name. Cookies and HSTS use it. */
export function isSecure(request: Request, trust: TrustProxy): boolean {
  return requestOrigin(request, trust).protocol === 'https:' || !isLoopbackRequest(request, trust);
}

/**
 * A browser sends Origin on every cross site POST, so a page on another site cannot act with the admin's cookie. A
 * request without Origin passes unless the browser says, with Sec-Fetch-Site, that it came from another site.
 */
export function sameOrigin(request: Request, trust: TrustProxy): boolean {
  const origin = request.headers.get('origin');
  if (origin === null) {
    const site = request.headers.get('sec-fetch-site');
    return site === null || site === 'same-origin' || site === 'none';
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === requestOrigin(request, trust).host;
}

/** Counts events per key inside a window. At the key limit it drops the key that was updated longest ago, so a flood of addresses cannot reset the counts of the others. */
export class WindowCounter {
  private readonly entries = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: () => number,
    private readonly maxKeys = MAX_TRACKED_KEYS,
  ) {}

  private recent(key: string): number[] {
    const cutoff = this.clock() - this.windowMs;
    const kept = (this.entries.get(key) ?? []).filter((at) => at > cutoff);
    if (kept.length === 0) this.entries.delete(key);
    else this.entries.set(key, kept);
    return kept;
  }

  blocked(key: string): boolean {
    return this.recent(key).length >= this.limit;
  }

  record(key: string): void {
    const kept = this.recent(key);
    // Re-inserting moves the key to the end of the map, so the first key is always the one updated longest ago.
    this.entries.delete(key);
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    this.entries.set(key, [...kept, this.clock()]);
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  /** Seconds until the oldest event leaves the window, at least 1. */
  retryAfterSeconds(key: string): number {
    const oldest = this.recent(key)[0];
    return oldest === undefined ? 1 : Math.max(1, Math.ceil((oldest + this.windowMs - this.clock()) / 1000));
  }
}

/**
 * Compares two values that are not passwords, such as the signature of a cookie, in time that does not depend on how
 * much of them matches. A difference in length is visible, which is fine for a value whose length is public.
 */
export function safeEqualBytes(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The cost of the password hash: the scrypt defaults of N = 2^14, r = 8 and p = 1, which take about 50 ms. */
const SCRYPT = { N: 16_384, r: 8, p: 1 } as const;
const KEY_BYTES = 32;
/** A longer password is refused without hashing it, so that one request cannot make the server hash a large input. */
const MAX_PASSWORD_CHARS = 1024;
/** How many password checks run at once. Each one uses a thread of the pool that file and DNS work shares. */
export const MAX_CONCURRENT_CHECKS = 4;

/** Derives a key from a password on the thread pool, so that the event loop keeps serving other requests. */
function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  const derived = Promise.withResolvers<Buffer>();
  scrypt(password, salt, KEY_BYTES, SCRYPT, (error, key) => (error ? derived.reject(error) : derived.resolve(key)));
  return derived.promise;
}

export interface AuthOptions {
  password: string;
  sessionSecret: string;
  trustProxy: TrustProxy;
  clock: () => number;
  /** How many password checks may run at once. The default is 4. */
  maxConcurrentChecks?: number;
}

export type LoginResult =
  | { ok: true; cookie: string | null }
  | { ok: false; status: 401 | 429; error: string; code: 'bad_password' | 'rate_limited' | 'busy'; retryAfter?: number };

interface Session {
  /** Unix seconds. */
  expires: number;
  id: string;
}

/**
 * The admin password and the session cookie. With an empty password, every request counts as signed in.
 *
 * The cookie is `<expiry>.<session id>.<signature>`. Logout adds the session id to a set that is kept in memory until
 * the cookie would have expired, so a copy of the cookie stops working too. A restart forgets that set, and a session
 * lasts twelve hours at most.
 */
export class AdminAuth {
  private readonly key: string;
  private readonly failures: WindowCounter;
  private readonly revoked = new Map<string, number>();
  /** The password is never kept as text for comparing. Both sides of a check are scrypt keys made with this salt, which is new for each process. */
  private readonly salt = randomBytes(16);
  private readonly expectedKey: Promise<Buffer> | null;
  private readonly maxChecks: number;
  private checking = 0;

  constructor(private readonly options: AuthOptions) {
    // Fails at startup when the proxy setting is not usable.
    proxyHops(options.trustProxy);
    // The password is part of the key, so changing it ends every session.
    this.key = deriveSecret(options.sessionSecret, `admin-session:${options.password}`);
    this.failures = new WindowCounter(MAX_LOGIN_FAILURES, LOGIN_WINDOW_MS, options.clock);
    this.maxChecks = options.maxConcurrentChecks ?? MAX_CONCURRENT_CHECKS;
    this.expectedKey = options.password === '' ? null : deriveKey(options.password, this.salt);
    // A failure to derive is reported by the first login. This keeps it from surfacing as an unhandled rejection before that.
    this.expectedKey?.catch(() => undefined);
  }

  get required(): boolean {
    return this.options.password !== '';
  }

  /** How many signed out sessions are remembered. Entries leave when their cookie would have expired. */
  get revokedCount(): number {
    this.forgetExpired();
    return this.revoked.size;
  }

  private sign(expires: string, id: string): string {
    return createHmac('sha256', this.key).update(`admin-session:${expires}.${id}`).digest('base64url');
  }

  private forgetExpired(): void {
    const now = this.options.clock();
    for (const [id, expires] of this.revoked) if (expires * 1000 <= now) this.revoked.delete(id);
  }

  /** The session in a cookie header, when the cookie is signed by this server and has not expired. */
  private read(cookieHeader: string | null): Session | null {
    const value = (cookieHeader ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
      ?.slice(SESSION_COOKIE.length + 1);
    const [expires = '', id = '', signature = '', ...extra] = (value ?? '').split('.');
    if (extra.length > 0 || !/^\d+$/.test(expires) || expires.length > MAX_EXPIRY_DIGITS || !/^[0-9a-f]{24}$/.test(id) || signature === '') return null;
    if (Number(expires) * 1000 <= this.options.clock() || !safeEqualBytes(signature, this.sign(expires, id))) return null;
    return { expires: Number(expires), id };
  }

  isSignedIn(cookieHeader: string | null): boolean {
    if (!this.required) return true;
    const session = this.read(cookieHeader);
    return session !== null && !this.revoked.has(session.id);
  }

  /** Ends the session in the cookie, so that a copy of the cookie is refused from now on. A cookie that is not valid changes nothing. */
  revoke(cookieHeader: string | null): void {
    const session = this.read(cookieHeader);
    if (!session) return;
    this.forgetExpired();
    this.revoked.set(session.id, session.expires);
  }

  private cookie(request: Request, value: string, maxAge: number): string {
    const secure = isSecure(request, this.options.trustProxy) ? '; Secure' : '';
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  }

  /**
   * Checks a password. An attempt is counted against the address before its password is compared, so that attempts
   * started together cannot all slip in ahead of the count. A right password clears the count. At most a few checks
   * run at once, and an attempt beyond that is turned away, because each one hashes on the thread pool.
   */
  async login(request: Request, remoteAddress: string | undefined, password: string): Promise<LoginResult> {
    if (!this.required || this.expectedKey === null) return { ok: true, cookie: null };
    const key = clientAddress(request.headers, remoteAddress, this.options.trustProxy);
    if (this.failures.blocked(key)) {
      return { ok: false, status: 429, error: 'Too many attempts. Try again in a few minutes.', code: 'rate_limited', retryAfter: this.failures.retryAfterSeconds(key) };
    }
    if (this.checking >= this.maxChecks) {
      return { ok: false, status: 429, error: 'The server is busy checking passwords. Try again in a moment.', code: 'busy', retryAfter: 1 };
    }
    this.failures.record(key);
    this.checking++;
    let matches = false;
    try {
      if (password.length <= MAX_PASSWORD_CHARS) {
        const [expected, given] = await Promise.all([this.expectedKey, deriveKey(password, this.salt)]);
        matches = timingSafeEqual(expected, given);
      }
    } finally {
      this.checking--;
    }
    if (!matches) return { ok: false, status: 401, error: 'That password is not right.', code: 'bad_password' };
    this.failures.clear(key);
    const expires = String(Math.floor(this.options.clock() / 1000) + SESSION_SECONDS);
    const id = randomBytes(12).toString('hex');
    return { ok: true, cookie: this.cookie(request, `${expires}.${id}.${this.sign(expires, id)}`, SESSION_SECONDS) };
  }

  logoutCookie(request: Request): string {
    return this.cookie(request, '', 0);
  }
}
