import { createHmac, randomUUID } from 'node:crypto';

/** The signature Sent puts on a webhook: `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`. */
export function signBody(secret: string, id: string, timestamp: number, raw: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.`).update(Buffer.from(raw, 'utf8')).digest('base64')}`;
}

/** The headers of one signed webhook delivery, in the version 2 form Sent uses. */
export function signedHeaders(secret: string, raw: string, nowSeconds = Math.floor(Date.now() / 1000), id = `msg_${randomUUID()}`): Record<string, string> {
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(nowSeconds),
    'webhook-signature': signBody(secret, id, nowSeconds, raw),
  };
}
