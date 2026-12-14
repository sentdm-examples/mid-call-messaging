import { createHmac, timingSafeEqual } from 'node:crypto';

/** How far a webhook timestamp may be from now, in either direction. */
export const REPLAY_WINDOW_SECONDS = 300;

export interface SignatureHeaders {
  /** The id that was signed. */
  id: string;
  timestamp: string;
  /** One or more `v1,<base64>` signatures, separated by spaces. */
  signature: string;
}

/**
 * Checks the signature Sent puts on a webhook: `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body` made with the
 * base64 decoded signing secret. The body must be the raw bytes as received. A signature whose timestamp is more than
 * five minutes away from now is refused, so a captured request cannot be replayed later.
 */
export function verifyWebhook(rawBody: Buffer, headers: SignatureHeaders, secret: string, nowSeconds = Date.now() / 1000): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const timestamp = /^\d{1,12}$/.test(headers.timestamp) ? Number(headers.timestamp) : Number.NaN;
  if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > REPLAY_WINDOW_SECONDS) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const digest = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.`).update(rawBody).digest('base64');
  const expected = Buffer.from(`v1,${digest}`);

  return headers.signature
    .trim()
    .split(/\s+/)
    .some((candidate) => {
      const received = Buffer.from(candidate);
      return received.length === expected.length && timingSafeEqual(received, expected);
    });
}

export interface WebhookHeaders extends SignatureHeaders {
  /** The unique id of the delivery, used to ignore a repeat. */
  eventId: string;
}

/**
 * Reads the headers of a delivery. Sent signs with the `webhook-*` headers, or with the older `x-webhook-*` set. The
 * two sets are never mixed. For the first, `webhook-id` is both the signed id and the event id. For the older set,
 * `x-webhook-id` is the signed id and `x-webhook-event-id` is the unique one.
 */
export function readWebhookHeaders(headers: Headers): WebhookHeaders {
  const get = (name: string) => headers.get(name) ?? '';
  if (headers.has('webhook-id')) {
    const id = get('webhook-id');
    return { id, eventId: id, timestamp: get('webhook-timestamp'), signature: get('webhook-signature') };
  }
  return { id: get('x-webhook-id'), eventId: get('x-webhook-event-id'), timestamp: get('x-webhook-timestamp'), signature: get('x-webhook-signature') };
}
