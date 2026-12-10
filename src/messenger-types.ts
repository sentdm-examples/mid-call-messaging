/** What the rest of the app needs from Sent for texts. `src/messenger.ts` implements it with the Sent SDK. */

export interface TextRequest {
  /** E.164 number. */
  to: string;
  /** The template name. */
  template: string;
  /** Values for the template variables, by variable name. */
  parameters: Record<string, string>;
  /** Makes a retry safe: the same key never sends twice. */
  idempotencyKey: string;
}

export interface TextAccepted {
  messageId: string;
}

export interface TextStatus {
  /** Sent's own status word, for example `queued`, `sent`, `delivered`, `failed`. */
  status: string;
  price: number | null;
  reason: string | null;
}

export type MessengerErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'rejected'
  | 'template_missing'
  | 'unavailable'
  | 'unknown';

/** A failure from Sent with a kind the caller can act on and a message that is safe to show. */
export class MessengerError extends Error {
  readonly kind: MessengerErrorKind;
  readonly code: string | null;
  /** True when the request may have reached Sent, so a retry must reuse the idempotency key. */
  readonly ambiguous: boolean;

  constructor(kind: MessengerErrorKind, message: string, options: { code?: string | null; ambiguous?: boolean } = {}) {
    super(message);
    this.name = 'MessengerError';
    this.kind = kind;
    this.code = options.code ?? null;
    this.ambiguous = options.ambiguous ?? false;
  }
}

export interface Messenger {
  sendText(request: TextRequest): Promise<TextAccepted>;
  textStatus(messageId: string): Promise<TextStatus>;
}
