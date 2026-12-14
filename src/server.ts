import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { type Api, BILL_PAGE_PATHS } from './api';
import { isSecure, proxyHops, type TrustProxy } from './auth';
import { isLoopbackHost } from './config';
import { LINK_KINDS } from './links';

/** The folder that holds the dashboard files. */
export const UI_DIR = resolve(import.meta.dirname, '..', 'ui');

/**
 * The pages load their own script, style, font and image files and put no script or style in the markup. The browser
 * call card needs more in connect-src, because the vendored voice client fetches from the Sent API and from the Sinch
 * calling engine that Sent uses. The call audio itself goes over WebRTC, which the policy does not cover.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' wss: https://api.sent.dm https://*.api.sinch.com https://rtc.sinch.com",
  "media-src 'self' blob:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const HSTS = 'max-age=31536000';

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '': 'text/plain; charset=utf-8',
};

/** Pages that have no file extension in the address. */
const PAGES: Record<string, string> = {
  '/': 'index.html',
  '/login': 'login.html',
  // The sample outage page behind the link in the text. Its address is the help folder plus the path of its link kind
  // in src/links.ts, and a short name for it. It shows no personal data, and the query string is never read. The bill
  // page is made by the router, because it depends on the token in the link.
  [`/help${LINK_KINDS.outage_status.path}`]: join('help', 'outage.html'),
  '/help/outage': join('help', 'outage.html'),
};

/** The service worker of the voice client. The client asks for it at the root of the site. */
const SERVICE_WORKER = join('vendor', 'sent-voice-client', 'sw.js');

export interface ServerOptions {
  api: Api;
  host: string;
  /** The port to listen on. 0 picks a free one. */
  port: number;
  trustProxy: TrustProxy;
  /** Replaces the folder of dashboard files. */
  uiDir?: string;
  /** How long close() waits for open requests before it cuts them. */
  closeGraceMs?: number;
}

export interface RunningServer {
  server: Server;
  /** The port the server listens on. */
  port: number;
  close(): Promise<void>;
}

/**
 * Finds the file for a path inside the dashboard folder, or null. The path is decoded once, and anything with a
 * parent segment, a backslash, a NUL byte, or a name that starts with a dot is refused before the disk is touched.
 */
export function resolveStatic(uiDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (decoded === '/sw.js') return join(uiDir, SERVICE_WORKER);
  const page = PAGES[decoded.replace(/\/+$/, '') || '/'];
  if (page) return join(uiDir, page);
  const segments = decoded.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment === '.' || segment.startsWith('.'))) return null;
  const file = resolve(uiDir, ...segments);
  return file.startsWith(uiDir + sep) ? file : null;
}

function headersOf(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

/**
 * Builds the HTTP server without listening, so that a host that owns the listening, such as Vercel, can use it. It
 * answers the API, the pages behind the links and the dashboard files, with the security headers on every answer.
 */
export function createHttpServer(options: Omit<ServerOptions, 'port' | 'closeGraceMs'>): Server {
  proxyHops(options.trustProxy);
  const uiDir = options.uiDir ?? UI_DIR;
  const loopback = isLoopbackHost(options.host);

  const finish = (response: ServerResponse, status: number, headers: Record<string, string | string[]>, body: Buffer | null, request: Request | null) => {
    const secure = request ? isSecure(request, options.trustProxy) : false;
    const out: Record<string, string | string[]> = { ...SECURITY_HEADERS, ...headers };
    if (!loopback || secure) out['strict-transport-security'] = HSTS;
    response.writeHead(status, out);
    response.end(body);
  };

  async function serveFile(file: string, request: Request, response: ServerResponse): Promise<void> {
    const type = CONTENT_TYPES[extname(file).toLowerCase()];
    const info = await stat(file).catch(() => null);
    if (!type || !info?.isFile()) return finish(response, 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, Buffer.from(JSON.stringify({ error: 'Not found.', code: 'not_found' })), request);
    const etag = `W/"${info.size}-${Math.floor(info.mtimeMs)}"`;
    const headers = { 'content-type': type, 'cache-control': 'no-cache', etag };
    if (request.headers.get('if-none-match') === etag) return finish(response, 304, { etag, 'cache-control': 'no-cache' }, null, request);
    finish(response, 200, { ...headers, 'content-length': String(info.size) }, request.method === 'HEAD' ? null : await readFile(file), request);
  }

  async function handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = incoming.method ?? 'GET';
    let request: Request;
    try {
      const hasBody = method !== 'GET' && method !== 'HEAD';
      request = new Request(`http://${incoming.headers.host ?? 'localhost'}${incoming.url ?? '/'}`, {
        method,
        headers: headersOf(incoming),
        ...(hasBody && { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: 'half' }),
      });
    } catch {
      return finish(response, 400, { 'content-type': 'application/json; charset=utf-8', connection: 'close' }, Buffer.from(JSON.stringify({ error: 'The request is not valid.', code: 'bad_request' })), null);
    }

    const pathname = new URL(request.url).pathname;
    const isApi = pathname.startsWith('/api/') || pathname === '/healthz' || pathname.startsWith('/webhooks/') || BILL_PAGE_PATHS.has(pathname.replace(/\/+$/, ''));
    if (isApi) {
      const answer = await options.api.handle(request, { remoteAddress: incoming.socket.remoteAddress });
      const headers: Record<string, string | string[]> = {};
      answer.headers.forEach((value, name) => {
        if (name !== 'set-cookie') headers[name] = value;
      });
      const cookies = answer.headers.getSetCookie();
      if (cookies.length > 0) headers['set-cookie'] = cookies;
      if (answer.status === 413) headers.connection = 'close';
      return finish(response, answer.status, headers, Buffer.from(await answer.arrayBuffer()), request);
    }

    if (method !== 'GET' && method !== 'HEAD') return finish(response, 405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' }, Buffer.from(JSON.stringify({ error: 'That method is not allowed here.', code: 'method_not_allowed' })), request);
    const file = resolveStatic(uiDir, pathname);
    if (!file) return finish(response, 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, Buffer.from(JSON.stringify({ error: 'Not found.', code: 'not_found' })), request);
    return serveFile(file, request, response);
  }

  const server = createServer((incoming, response) => {
    handle(incoming, response).catch(() => {
      if (!response.headersSent) finish(response, 500, { 'content-type': 'application/json; charset=utf-8' }, Buffer.from(JSON.stringify({ error: 'Something went wrong on the server. Check the server log.', code: 'internal' })), null);
      else response.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}

/** Builds the server and listens on the host and port of the options. */
export function startServer(options: ServerOptions): Promise<RunningServer> {
  const server = createHttpServer(options);
  const started = Promise.withResolvers<RunningServer>();
  server.once('error', started.reject);
  server.listen(options.port, options.host, () => {
    server.off('error', started.reject);
    started.resolve({
      server,
      port: (server.address() as AddressInfo).port,
      close: () => closeServer(server, options.closeGraceMs ?? 5_000),
    });
  });
  return started.promise;
}

/** Stops taking connections, lets requests in flight finish, and cuts what is left after the grace period. */
export function closeServer(server: Server, graceMs: number): Promise<void> {
  const closed = Promise.withResolvers<void>();
  const timer = setTimeout(() => server.closeAllConnections(), graceMs);
  server.close(() => {
    clearTimeout(timer);
    closed.resolve();
  });
  server.closeIdleConnections();
  return closed.promise;
}
