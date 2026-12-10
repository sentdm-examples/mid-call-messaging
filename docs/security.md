# Security design

## The caller

Everything a caller says is a request from the public, and the caller is not trusted to be the account holder. The system prompt says so, and the code does not depend on the prompt: each rule below is enforced in `src/` and has a test.

## Where a text goes

Every text goes to the number on file for the account. No method of the text service (`src/texts.ts`) takes a phone number: it takes a call id and a customer id, reads the number from the stored customer, and hands it to the messenger. No tool has an argument for a number. A caller who says "text my other phone" cannot make the app send to it, and a caller ID that is not the account's number gets no text of its own.

Caller ID identifies nobody. It is logged as present or absent and keys the lookup limits. Every call, from a phone or a browser, asks for the 8 digit account number and then for the mobile number on the account. The server captures the spoken digits, so the model never sees either, and compares the last 10 digits of the mobile with `timingSafeEqual`. An unknown account and a wrong mobile take the same time and give the same neutral answer, so a caller cannot tell which was wrong. A match is what the model is told before it learns the last two digits of the number on file and the outage state of the area.

The server reads each number back and waits for a yes, so a speech engine mistake does not count as a mismatch. The read back is spoken only: it is never logged, stored or shown to the model. The account number and the mobile are spoken aloud, so a bystander can hear them, and a social engineer who has them has only what a bill or an email shows. They are not secrets. The code text is the real proof: it goes to the number on file, and the bill link needs it.


Three mismatches in one call lock it: the call is flagged and transferred to support. Every mismatch also counts as a lookup failure for the hourly limit of the caller number and for the global limit. A call whose caller number is already past the limit is locked before anything is compared, even for a right pair. Once a call is identified, the account cannot change for that call.

A caller who asks the agent to tell or reset an account number, password, passcode, PIN, login or username is refused by the server with a fixed line, in any state, and the model is not asked to answer. The agent never has or says an account number, a password, a PIN or the full mobile. Three refusals are allowed per call and the fourth ends the call with the reason and flag `credential_requests`. A `yes` right after a refusal counts as asking for support.

`transfer_to_support` takes a reason. `caller_requested` is allowed only when one of the caller's last two utterances asks for a person, and `cannot_help` only after at least 3 model turns since identification and a model line that says it cannot help. Any other transfer is refused and logged as `transfer_refused`, so a caller or an injected instruction cannot send the call away at will. System transfers (lockout, model outage, limits) are unchanged.

## Verification codes

- A code is 6 digits from `crypto.randomInt`, left padded with zeros.
- The code is stored only as an HMAC-SHA256 over the call id, the customer id and the digits, keyed with a pepper. The pepper is `CODE_PEPPER`, or a value derived from `SESSION_SECRET` when it is empty. The clear code exists in memory only between its creation and the request to the messenger.
- A code is valid for 5 minutes. The lifetime is a constant in `src/config.ts`, not a setting, because a longer window would weaken the check.
- One code is active per call. Issuing a new one marks the earlier one superseded, and a database index allows only one active row per call.
- The check compares hashes with `crypto.timingSafeEqual`.
- The attempt budget is `MAX_CODE_ATTEMPTS` wrong reads (3 by default) per call, added up over every code the call was sent, not per code. Asking for a new code does not reset it. The last wrong read locks the call: the code is marked locked, the call is flagged, the caller hears that the call goes to support, and the call is transferred. No new code can be issued on a locked call.
- A code that was used cannot be used again, and no new code is issued after a success.
- When a code text definitely fails (Sent rejects it), the new code is marked void and the places it took in the limits are given back. The code it replaced becomes active again, so a rejected resend leaves the earlier code usable.
- The verified state is bound to the call id and the customer. A code used for another customer does not count.

The model never sees a code and never sees the digits the caller reads. While the call waits for a code, the conversation reads the digits out of what the caller said ("four eight two", "4 8 2", "oh" for zero, "double" and "triple") and checks them on the server. Only a short note reaches the model: the code was correct, wrong with the attempts left, expired, or not a full code. A partial read is kept in memory for that call and is dropped when the call ends. Speech counts as a code read when it holds three or more digits, or when a partial read is waiting and digits are at least half of the words. A correction of a read the server already handled is not checked as a new guess, so it does not spend an attempt. Speech that is not a code read goes to the model as usual, so a spoken account number reaches the model.

Speech to text runs at Sent, so Sent hears the digits. The code also passes through Sent and the carrier as the text itself. The server-side check keeps the digits from the model, the language model provider, the database and the logs. It does not keep them from Sent.

## Links

The model picks a link kind from a fixed list (`outage_status` and `bill`) and never writes an address. The address is `LINK_BASE_URL` and the path of the kind. The outage link is public and carries nothing about the caller. The bill link adds `?t=<token>`, where the token is `v1.<base64url customer id>.<expiry seconds>.<base64url HMAC>`. The HMAC key is an HKDF of a link secret derived from `SESSION_SECRET`, so no other use of that secret can forge a token. The token holds the internal customer id and an expiry, and no name, phone number or account number.

The `bill` link needs a verified call. The check is in the tool and again in the text service, so a model that asks for it before verification gets a refusal and a `link_refused` event. The balance due appears in a tool result only after a bill link was sent.

The bill link is a capability link. Possession of the texted link is the proof: the text goes only to the number on file, after a verified code, and the link works until it expires (`LINK_TTL_MINUTES`, 30 by default, 5 to 1440). `/help/billing` trusts only the verified token, ignores every other query parameter and never echoes the token. Any invalid, expired, tampered or unknown token gets the same `410` page, and a customer who is no longer active gets it too. The page shows a sample bill with no login: the holder's first name and last initial, the plan, the last four digits of the account number, dates, lines and the amount due. It carries no phone number, full account number or address. Its headers are `no-store`, `no-referrer` and `noindex`.

`/help/outage` is public and static and holds no personal data. When `LINK_BASE_URL` is not set it defaults to `PUBLIC_BASE_URL` plus `/help`, or to an `example.com` style placeholder. A real site behind `LINK_BASE_URL` should add its own checks.

## Limits

All limits are counted in the SQLite store in one step, so two requests at the same moment cannot both take the last place.

| Limit | Default | Setting |
| --- | --- | --- |
| Codes per call | 3 | `MAX_CODES_PER_CALL` |
| Codes per account per hour | 3 | `MAX_CODES_PER_NUMBER_PER_HOUR` |
| Links per call | 3 | `MAX_LINKS_PER_CALL` |
| Links per account per hour | 6 | `MAX_LINKS_PER_NUMBER_PER_HOUR` |
| Wrong code reads per call, across all its codes | 3 | `MAX_CODE_ATTEMPTS` |
| Texts per call, all kinds, failed ones included | 8 | fixed in `src/limits.ts` |
| Account and mobile mismatches per call | 3 | fixed in `src/tools.ts` |
| Mismatches per caller number per hour | 10 | `MAX_LOOKUP_FAILURES_PER_HOUR` |
| Caller turns per call | 40 | `MAX_TURNS` |
| Seconds per call | 600 | `MAX_CALL_SECONDS` |

The lookup limit counts account and mobile mismatches, per caller number, under a hash so the table holds no phone numbers. All callers together are capped at 5 times the setting, and calls with no caller number share one count. Past a cap the call is transferred to support. The hourly code and link limits are per account, and every account has one number. A place is given back only when a text definitely did not go out. A text that may have gone out keeps its place. The turn and time limits are checked when the caller speaks, and a call that is over a limit gets a spoken goodbye and a hang up. The agent registered at Sent has its own call length, set by `agent create`.

Every send carries an idempotency key built from the call, the kind and a sequence number. A send that fails in a way that may have reached Sent is tried again, up to 3 tries, under the same key, so a text that did go out is not sent twice. If every try stays unconfirmed, the model is told delivery is not confirmed.

## What is stored

- Calls: an id, the Sent session id, the masked caller number, the account, start and end times, the end reason, the state, whether it was transferred and why it was flagged.
- Timeline events per call: the kind and a small JSON detail, with any run of 5 or more digits replaced by `[digits]`. See [features](features.md#timeline-events).
- Codes: the HMAC, the expiry, the attempt count and the status. Never the code.
- Texts: the kind, the link kind, the masked recipient, the template name, the Sent message id, the delivery status, the price and a short reason, and the idempotency key. Never the text body.
- Limit counters and webhook event ids, deleted after a day. The failure reason of a text has runs of 5 or more digits removed.
- The demo customers, with their full numbers. They are fictional. A file set with `CUSTOMERS_FILE` holds real phone numbers: never commit it (`.gitignore` and `.dockerignore` list `customers.json`), and protect the database file and the volume too, because the numbers are copied into the `customers` table.

Not stored: a transcript, what the caller said, the digits the caller read, the clear code, or the full number of a caller. Calls, events and texts are not deleted by the app. Delete the database file to remove them.

What leaves the process: the caller's utterances, the tool results and the system prompt go to the language model provider you choose, including a spoken account number. The provider does not receive a code or the digits read back, the full number on file, or a link address. Logs run through a filter that replaces runs of 5 or more digits, and warnings never print a code, a key or a full number.

There is no transcript feature, so no conversation text can be read back from the dashboard.

## The dashboard

The code is in `src/auth.ts`, `src/api.ts`, `src/signature.ts` and `src/server.ts`.

Admin access: `ADMIN_PASSWORD` must have at least 10 characters when `HTTP_HOST` is not a loopback address, and `SESSION_SECRET` at least 16, or the app refuses to start. On a loopback host an empty password means no login, and the app warns at startup. In that case a request whose `Host` is not loopback is refused with `403 bad_host`, so a rebinding page cannot reach the open dashboard under another name.

- The password is compared as SHA-256 digests with `timingSafeEqual`.
- The session cookie is `mcm_admin_session`, holding an expiry time and a base64url HMAC-SHA256. The key comes from `SESSION_SECRET` and the admin password, so changing either ends every session. Flags: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age=43200` (12 hours). It is `Secure` when the connection is https, when a trusted proxy reports https, or when the host name is not loopback.
- Five failed logins per client address in five minutes are refused with `429` and `Retry-After`. The attempt is counted before the password is compared, and a success clears the count. The counter drops the oldest address at its limit. The client address is the socket address, or with `TRUST_PROXY` the `X-Forwarded-For` entry counted from the right by the number of proxies. `TRUST_PROXY` must be `true`, `false` or a whole number of hops, and any other value stops startup. Set it only when a proxy overwrites that header. The count lives in memory.
- Logout revokes that cookie until the app restarts. Revocations are in memory, so a restart forgets them, and a session still ends by itself after 12 hours. Changing `ADMIN_PASSWORD` or `SESSION_SECRET` ends every session.
- Every request that is not a `GET`, except the webhook, must carry an `Origin` host equal to the request host (`X-Forwarded-Host` behind a trusted proxy), or the request is refused with `403`. A request without `Origin` passes unless `Sec-Fetch-Site` says it is cross site.
- Every request body is limited to 32768 bytes, checked from `Content-Length` and again while streaming. Errors are JSON with no stack trace.
- No route sends a text. The only dashboard action that talks to Sent is reading the status of a text, plus minting a browser call token for the admin.
- The browser call token route is admin only, limited to 10 tokens a minute per client address, and a token lives 900 seconds.
- Static files are served from `ui/` only. Names with `..`, a backslash, a NUL byte or a leading dot are refused.

Every response carries `Content-Security-Policy`:

```text
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
font-src 'self'; connect-src 'self' wss: https://api.sent.dm https://*.api.sinch.com https://rtc.sinch.com;
media-src 'self' blob:; worker-src 'self'; object-src 'none'; base-uri 'none';
form-action 'self'; frame-ancestors 'none'
```

The pages have no inline script or style. The `connect-src` list is wider than `'self'` because the browser call page uses the vendored Sent voice client in `ui/vendor`, which reaches Sent and the calling engine Sent uses. The policy has not been run against a real browser call, so a change of the voice client may need a change here.

The other headers are `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin` and `Permissions-Policy: microphone=(self), camera=(), geolocation=()`. `Strict-Transport-Security: max-age=31536000` is sent when `HTTP_HOST` is not loopback or the request is secure. API responses are `no-store`.

## The webhook

`POST /webhooks/sent` reads `webhook-id`, `webhook-timestamp` and `webhook-signature`. The older `x-webhook-*` names are accepted too. The signature is `v1,` and the base64 HMAC-SHA256 of `id.timestamp.rawbody`, keyed with the base64 decoded `WEBHOOK_SECRET`. Several signatures in one header are allowed. The compare is constant time and the timestamp must be within 300 seconds of the clock in either direction. A bad signature gets `401` and a missing `WEBHOOK_SECRET` gets `503`.

The webhook id is claimed once in the `webhook_events` table, which is pruned after a day. A repeat gets `200` and changes nothing. For the older header set the id is the `x-webhook-event-id` header.

The app also polls Sent for the status of texts that are not final (`src/status-poller.ts`). It reads only message ids the app created, from its own `texts` table, for texts younger than 15 minutes, and applies the same forward only rule, so a late read never moves a status back.

`message.*` events except `message.received` update the status of the text with that message id. A status never moves backward. Every other event is acknowledged and ignored.

## Serve mode

With `VOICE_MODE=serve`, Sent opens the WebSocket to `/voice/ws`, so the app has to check who is connecting.

- The handshake carries `X-Webhook-ID` (the agent id), `X-Webhook-Event-ID` (the session id), `X-Webhook-Timestamp` and `X-Webhook-Signature`. The signature is the HMAC-SHA256 of `id.timestamp.` with an empty body, keyed with the base64 decoded `SENT_VOICE_SIGNING_SECRET`, compared in constant time.
- The checks run before the upgrade, in this order. A missing header, a bad signature or a timestamp more than 5 minutes off gets `401`. A signature made for another agent id gets `403`. A bad session id or a missing `sent.voice.v1` subprotocol gets `400`. A session id already used gets `409`. Every refusal is the same plain body with no detail.
- The session id is claimed in the store (`voice:<id>`), so with Postgres every instance shares it, and ids are pruned after a day. A refused try does not take the id.
- The signature covers the agent id and the timestamp, not the session id, and not the frames. A handshake that someone captured could therefore be sent again with a new session id until its timestamp is 5 minutes old. The session id check stops an exact repeat and nothing more, so treat the signing secret and the TLS channel as the protection. Whoever connects still has to pass the account number, the mobile and the code, and every limit applies.
- Frames use the SDK's decoder. A malformed frame closes the socket with 1002, a frame over 64 KB with 1009, and a connection that never starts a session is closed after 10 seconds. A second `session.start` is ignored. Frame text is never logged.
- The signing secret is required with `VOICE_MODE=serve`, must start with `whsec_`, and is never printed. `agent create --websocket-url` and `agent rotate-secret` save it to `.env` and do not print it. After `rotate-secret` the old secret stops working, so update the deployed variable straight away.
- Vercel has no file system you can rely on, so the entry refuses SQLite and `VOICE_MODE=connect` and answers `503` JSON that names the setting. The message holds no secret.
- Counters, codes and used session ids live in Postgres, so they hold across function instances. The login lockout and revoked sessions still live in the memory of one instance, so they apply per instance.

## Process errors

An unhandled promise rejection is logged and the app keeps running, so live calls are not dropped for one failed task. An uncaught exception is logged and the process exits with code 1.

## Secrets

Keys come from environment variables. `.env` is ignored by git and by the Docker build. The Sent key goes to Sent only. `agent create` and `agent rotate-secret` write secrets to `.env` and do not print them. The startup warnings list the unsafe settings by name and never print a value.

## What this does not protect against

- A caller who holds the phone that the number on file belongs to. The code proves possession of that phone, and nothing more.
- A person who reads a text on a locked screen, or a forwarded link text.
- Sent, the carrier and the language model provider, which see the traffic that passes through them as described above.
- SIM swap, and a number that was recycled to a new owner. The demo does not know either.
- More than one instance on SQLite. Counters and codes live in one SQLite file, so two instances with separate files would each keep their own counts. Use Postgres for more than one instance.

## Known limits

- The bill link is a bearer link. Anyone who gets the text, or sees it on a lock screen or in a forward, can open the bill until the link expires, so keep `LINK_TTL_MINUTES` short. A real site should add its own checks.
- The Content-Security-Policy allows `connect-src wss:` because the voice client needs it. That is wider than a fixed list of hosts.
- A transcript that is mostly the agent's own recent words, with no digit run, is dropped as an echo. The filter is a heuristic and not a security control.
- The shape log line (`capture account shape: d d n4 ...`) shows word lengths and kinds of what the speech engine wrote, never a digit value. A word that is not a digit word is shown in letters, so a caller who says a word aloud appears in the log.
- A code is bound to the call id and the customer, not to the Sent session id.
- Revoked admin sessions and the login lockout live in memory, so a restart forgets them, and each serverless instance keeps its own.
