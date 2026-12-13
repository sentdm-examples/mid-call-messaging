# Features

## Modes

- Always on (`VOICE_MODE=connect`, the default): the app connects out to Sent and holds one connection. It runs in Docker, on Render or on a local machine, with SQLite or Postgres.
- Serverless (`VOICE_MODE=serve`): Sent opens one WebSocket to `wss://YOUR-DOMAIN/voice/ws` for each call, with a signed handshake, and one session runs per connection. It runs on Vercel and needs Postgres. See [going live](going-live.md#vercel).

Both modes run the same conversation, tools and rules.

In serve mode there are no timers. Delivery status is read from Sent when the dashboard lists calls (capped at 3 seconds) and after each call, at 2, 5 and 10 seconds. The webhook is optional. Writes for a call are queued behind the call and flushed at the end. A call is limited by the maximum duration of the function, so `MAX_CALL_SECONDS` defaults to 270 on Vercel.

## What a call does

1. The agent greets the caller as Brightline Fiber and says it is an AI.
2. Every call asks for the 8 digit account number, then for the mobile number on the account. The server captures the spoken digits and the model never sees them. After each number the server reads it back (`I heard 4 0 2 8 1 7 3 5. Is that right?`, and `I heard a number ending in 0 1 1 1. Is that right?` for the mobile) and waits for a yes. The model stays quiet during these steps. The match compares the last 10 digits of the mobile.
3. For the outage link the matched account is enough. For the bill link the caller must also read back a code that was texted to the number on file.
4. The agent texts the link to the number on file, mid call, and says it is on the way.
5. After 3 wrong codes, or 3 account and mobile mismatches, the call is flagged and transferred to the support line.

Caller ID is only logged (present or absent) and keys the lookup limits. It does not identify anyone.

## Read back and confirm

- The read back line is spoken only. It is never logged, stored or shown to the model. The log keeps a label such as `server line spoken: read back the account number`.
- The answer is read as yes or no. Yes words include `yes`, `yeah`, `correct`, `right`, `haan` and a lone `ji`. No words include `no`, `wrong`, `galat`, `nahi` and `ji nahi`. `not right` is a no, and an answer with both is unclear.
- A no clears the digits and asks again. It is not a mismatch and is not a lookup failure. A confirmed account stays when only the mobile is rejected.
- Digits in the answer are a new reading and are read back again.
- An unclear answer is asked once (`Please say yes or no.`) and then counts as a no.
- Each read and each rejected read back uses one of 12 capture rounds per call. After the 12th the call is locked (`capture_failed`) and goes to support.
- A corrected transcript of a number being confirmed that differs from the one read back is read back again. The same words, or a correction of a yes or no, are ignored.

## Credential requests

A caller who asks the agent to tell or reset an account number, password, passcode, PIN, login or username gets a fixed line from the server, not the model: it says those cannot be given out on a call, points to the bill and the account email, and offers support. The state does not change, and the timeline records `credential_request_refused` with a count. The check is skipped when the speech holds digits, because the caller is then giving a number.

Three refusals per call get the line. The fourth ends the call with the reason and flag `credential_requests`. A `yes` right after a refusal reaches the model as a request for support, so the transfer rule has the caller's own words. The agent never has or says an account number, a password, a PIN or the full mobile. After identification it may say only the last two digits of the number on file.

## Tools

| Tool | What it does | Refused when |
| --- | --- | --- |
| `send_verification_code` | Issues a 6 digit code and texts it to the number on file. Moves the call to `awaiting_code`. | The call is not identified, already verified, locked, or a code limit is reached. |
| `send_link` | Texts a link of kind `outage_status` or `bill`. The `bill` result includes the balance due. | Unknown kind, the call is not identified, `bill` without verification, or a link limit is reached. |
| `transfer_to_support` | Transfers the call to `SUPPORT_LINE_NUMBER`. The `reason` is `caller_requested` or `cannot_help`. | `caller_requested` is allowed only when one of the caller's last two utterances asks for a person. `cannot_help` needs at least 3 model turns since identification and a model line that says it cannot help. Anything else is refused with a `transfer_refused` event and the agent keeps helping. If the transfer does not connect, the agent keeps helping. |
| `end_call` | Ends the call after a goodbye. | Never refused. |

There is no identify tool. The account number, the mobile and the code are never tool arguments or results: the server captures and checks the digits, and the model only gets a note about the outcome. A mismatch gives the same neutral note for an unknown account and for a wrong mobile. System transfers (lockout, model outage, limits) do not go through the tool and are unchanged. See [security](security.md#verification-codes).

## State rules

A call is in one of nine states.

| State | Meaning | Leaves it by |
| --- | --- | --- |
| `greeting` | The greeting is being spoken. | The call asks for the account number. |
| `awaiting_account` | The server waits for 8 digits. | The digits are heard (`confirming_account`). |
| `confirming_account` | The account number was read back and a yes or no is awaited. | Yes (`awaiting_mobile`), or no (`awaiting_account`). |
| `awaiting_mobile` | The server waits for the mobile number. | The mobile is heard (`confirming_mobile`). |
| `confirming_mobile` | The mobile was read back and a yes or no is awaited. | Yes, then a match (`identified`) or a mismatch, or no (`awaiting_mobile`). The third mismatch locks the call. |
| `identified` | The account and mobile matched. | A code is sent. |
| `awaiting_code` | A code was texted. The digits the caller says go to the server check. | A correct code (`verified`), an expired or missing code (back to `identified`), or the last wrong read of the call's budget (`locked`). |
| `verified` | The code was correct. The bill link may be sent. | The call ends. |
| `locked` | Too many wrong codes or mismatches. The call is flagged and goes to support. | The call ends. |

The account cannot change once the call is identified.

## Limits

| Limit | Default | Setting |
| --- | --- | --- |
| Codes per call | 3 | `MAX_CODES_PER_CALL` |
| Codes per account per hour | 3 | `MAX_CODES_PER_NUMBER_PER_HOUR` |
| Links per call | 3 | `MAX_LINKS_PER_CALL` |
| Links per account per hour | 6 | `MAX_LINKS_PER_NUMBER_PER_HOUR` |
| Wrong code reads per call, across all its codes | 3 | `MAX_CODE_ATTEMPTS` |
| Code lifetime | 5 minutes | fixed |
| Texts per call, any kind | 8 | fixed |
| Account and mobile mismatches per call | 3 | fixed |
| Capture rounds per call (reads and rejected read backs) | 12 | fixed |
| Credential request refusals per call | 3, the fourth ends the call | fixed |
| Mismatches per caller number per hour | 10 | `MAX_LOOKUP_FAILURES_PER_HOUR` |
| Caller turns per call | 40 | `MAX_TURNS` |
| Seconds per call | 600 | `MAX_CALL_SECONDS` |
| Silence before a prompt | 20 seconds, 40 while a code is expected | `SILENCE_SECONDS` |

## Link kinds

| Kind | Path on `LINK_BASE_URL` | Needs | Spoken as |
| --- | --- | --- | --- |
| `outage_status` | `/outage` | an identified account | outage status link |
| `bill` | `/billing` | a verified caller | bill link |

The `outage_status` link is public and carries no token. The `bill` link is `LINK_BASE_URL/billing?t=<token>`, a signed expiring link described under [Links](#links) below.

## Timeline events

The dashboard shows these per call, with masked numbers and no transcript.

| Event | When |
| --- | --- |
| `call_started` | The call connected. Records whether a caller number was present. It is not used to identify. |
| `identity_step` | A step of the identity check, as `step`: `account_confirming`, `account_confirmed`, `account_rejected`, `mobile_confirming`, `mobile_confirmed`, `mobile_rejected`, and the trouble steps `mobile_partial`, `hearing_trouble` and `capture_failed`. |
| `credential_request_refused` | The caller asked for a credential and the server declined, with the count. |
| `identity_checked` | The account and mobile were compared: `match` or `mismatch` (with the attempt). |
| `identity_blocked` | The hourly lookup limit for the caller number or all callers stopped the check. |
| `identified` | The account and mobile matched, with `by: account_and_mobile`. |
| `code_sent` | A code text was tried, with the masked recipient and the outcome (`sent`, `unconfirmed` or `failed`). |
| `code_checked` | The caller's digits were checked: `verified`, `wrong` (with attempts left), `expired`, `none` or `locked`. |
| `link_sent` | A link text was tried, with the link kind, the masked recipient and the outcome. |
| `link_refused` | A bill link was asked for without verification. |
| `limit_reached` | A limit stopped a text. |
| `silence` | The caller said nothing for the silence time. The first one prompts, the second ends the call. |
| `empty_answer` | The model returned no words and no tool. The first is retried, the second gets a spoken fallback. |
| `tool` | A tool ran, by name and whether it succeeded. |
| `locked` | The last wrong code, the third mismatch or the 12th capture round was used. |
| `transfer_refused` | A `transfer_to_support` call did not meet its rule, with the reason. |
| `transfer_requested`, `transferred`, `transfer_failed` | The transfer started, connected or did not connect. |
| `llm_error` | The language model failed, with the error kind. |
| `ended` | The call ended, with the reason. |

## Reliability

- An empty model answer is retried once, then the caller hears a short fallback line.
- When the model or a tool is slow, the caller hears "One moment." or "One moment while I take care of that."
- The Sent messenger makes no SDK retries. The text service retries an unconfirmed send under one idempotency key and stops after 15 seconds in total.
- A transcript is ignored as an echo when it has no run of 3 or more digits, has at least 4 words, and at least 4 of its words, and at least 60 percent of them, sit inside runs of 3 words that the agent said in that order in the last 15 seconds. A plain request that reuses single words of the agent is not dropped. This is what a laptop speaker heard by the microphone looks like. Use headphones for a browser call.
- By default the agent finishes its sentences. `SPEECH_INTERRUPTIBLE=true` lets the caller talk over it.

## Corrections

Sent re-transcribes the caller's last words after a pause and marks the new transcript `correction: true`. The call starts in `awaiting_account` from the moment the greeting is sent. The rules:

- A partial digit read that is followed by a correction is replaced by it.
- A full read of the account number that was only kept in memory (the mobile is awaited) is replaced by the corrected one.
- A correction of a read that was already compared, a mobile or a code, is ignored, so nothing is compared twice and no attempt is spent on a better transcript of the same words.
- A correction that arrives while a model request is in flight cancels it. The model is asked again with the corrected words. When the corrected words are an account number, the question for the mobile is asked again once.

## Model nudge

Some models say "one moment, I will send the code" and stop without calling a tool. If a reply promises an action, or asks for a code that was never texted, and calls no tool, the server asks the model once more to call the tool. The turn log notes `promised an action without a tool, asked again`. The prompt says the tool call goes in the same reply as the words that announce it, and that the code is asked for only after the tool result.

## Text delivery

Each text is stored with a status. It starts at `pending`, becomes `accepted` when Sent takes it, and moves on to `delivered`, `read` or `failed`. A status never moves backward. `unconfirmed` means every try failed in a way that may have reached Sent.

The status comes from two sources, and both apply the same forward only rule:

- A poller in the app (`src/status-poller.ts`) runs always. Every 5 seconds it reads the status from Sent of texts younger than 15 minutes that are not final, at most 20 per tick, 3 reads at a time, each read limited to 10 seconds. Delivery status therefore works with no webhook.
- The webhook is optional and faster. Readiness shows it as OK and explains that the poller covers a missing one.

## Links

Each link is `LINK_BASE_URL` and the path of its kind. The bill link adds a token. When `LINK_BASE_URL` is not set, it is `PUBLIC_BASE_URL` plus `/help` if that is set, and otherwise an example address that opens nothing.

The app serves sample pages at `/help/outage`, `/help/billing` and the alias `/help/bill`.

- `/help/outage` is public and static, holds no personal data and carries no token.
- The bill token is `v1.<base64url customer id>.<expiry seconds>.<base64url HMAC>`. The HMAC key comes from an HKDF of the link secret, and the link secret comes from `SESSION_SECRET`. The life is `LINK_TTL_MINUTES`, 30 by default, 5 to 1440.
- `/help/billing` trusts only a verified token and ignores every other query parameter. It never echoes the token. Any invalid, expired, tampered or unknown token gets the same `410` page, so the answer says nothing about why.
- With a good token the page shows a sample bill with no login: the holder's first name and last initial, the plan, `Account ending in NNNN`, the statement and due dates, the lines and the amount due, and a disabled `Pay now (sample)` button. The headers are `no-store`, `no-referrer` and `noindex`.

The sample bill is made from the plan and the balance only. The plan charge is Fiber 300 at 49.99, Fiber 500 at 64.99, Fiber 1 Gig at 79.99, and any other plan at 59.99. The line `Other charges and credits` is the balance minus the plan charge, so it can be negative. The statement date is the first of the current UTC month and the due date is 14 days later. The amount due is the customer's balance.

A real site should take the token from the link, check it the same way or ask this app, and add its own checks. Set `LINK_BASE_URL` to that site.

Readiness warns when the link host is an example address or a loopback address. A link on loopback opens only on the same computer, so for a phone use a tunnel and set `PUBLIC_BASE_URL`.

## Configuration reference

Every variable is in `.env.example` with its safe default. The code that reads them is `src/config.ts`, which stops the app with a list of every problem it finds.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SENT_DM_API_KEY` | none, required | Sent API key. |
| `SENT_VOICE_AGENT_ID` | none, required | Id printed by `npm run setup:agent`. |
| `SENT_SANDBOX` | `false` | `true` makes Sent validate and not deliver. |
| `WEBHOOK_SECRET` | empty | Sent webhook signing secret. Optional. Empty refuses webhooks, and the status poller still works. |
| `LLM_PROVIDER` | `anthropic` | `anthropic` or `openai` (any compatible endpoint). |
| `LLM_API_KEY` | none, required | Key for the provider. |
| `LLM_MODEL` | `claude-haiku-4-5` or `gpt-4o-mini` | Model name. |
| `LLM_BASE_URL` | empty | Address of an OpenAI compatible server. |
| `LLM_TIMEOUT_SECONDS` | `8` | 1 to 60. |
| `BUSINESS_NAME` | `Brightline Fiber` | Up to 40 characters, used in the greeting and the texts. |
| `SUPPORT_LINE_NUMBER` | none, required | Transfer target. |
| `DEFAULT_COUNTRY_CODE` | `+1` | Used for numbers without a country code. |
| `TEMPLATE_VERIFICATION_CODE` | `verification_code` | Template for the code. |
| `TEMPLATE_ACCOUNT_LINK` | `account_link` | Template for the link. |
| `VERIFICATION_PARAM` | `code` | The variable of the code template. It must match the template's variable name. |
| `PUBLIC_BASE_URL` | empty | The address people reach this app at, with no path. https, or http on loopback. |
| `LINK_TTL_MINUTES` | `30` | 5 to 1440. How long the bill link stays valid. |
| `LINK_BASE_URL` | `PUBLIC_BASE_URL` plus `/help`, else `https://help.brightline-fiber.example` | Base of every link. |
| `MAX_CODES_PER_CALL` | `3` | 1 to 10. |
| `MAX_CODES_PER_NUMBER_PER_HOUR` | `3` | 1 to 20. |
| `MAX_LINKS_PER_CALL` | `3` | 1 to 10. |
| `MAX_LINKS_PER_NUMBER_PER_HOUR` | `6` | 1 to 50. |
| `MAX_LOOKUP_FAILURES_PER_HOUR` | `10` | 1 to 100. Account and mobile mismatches per caller number per hour, each counted as a lookup failure. All callers together are capped at 5 times this. Calls with no caller number share one count. |
| `MAX_CODE_ATTEMPTS` | `3` | 1 to 10. Wrong reads per call in total, not per code. |
| `MAX_TURNS` | `40` | 4 to 200. |
| `MAX_CALL_SECONDS` | `600` | 30 to 3600. |
| `SILENCE_SECONDS` | `20` | 5 to 120. Silence before "Are you still there?". Twice as long while a code is expected. A second silence ends the call. |
| `HTTP_HOST` | `127.0.0.1` | Bind address. |
| `PORT` | `8080` | HTTP port. |
| `ADMIN_PASSWORD` | empty | At least 10 characters unless `HTTP_HOST` is loopback. |
| `SESSION_SECRET` | empty | At least 16 characters. Required unless `HTTP_HOST` is loopback. |
| `CODE_PEPPER` | derived | Optional key for the code hash, at least 16 characters. |
| `TRUST_PROXY` | empty | `true`, `false` or the number of proxies in front of the app. Anything else stops startup. |
| `DATABASE_PATH` | `data/app.db` | SQLite file. Ignored when `DATABASE_URL` is set. |
| `DATABASE_URL` | empty | A `postgres://` or `postgresql://` address. Required on Vercel. |
| `DATABASE_POOL_MAX` | `3` | 1 to 20. Connections held to Postgres. |
| `VOICE_MODE` | `connect` | `connect` or `serve`. |
| `SENT_VOICE_SIGNING_SECRET` | empty | The agent's signing secret, starting with `whsec_`. Required when `VOICE_MODE=serve`. |
| `CUSTOMERS_FILE` | empty | JSON file of customers that replaces the demo accounts. |
| `CUSTOMERS_JSON` | empty | The same customers as an inline JSON array, with the same fields and checks. Not allowed together with `CUSTOMERS_FILE`. |
| `SPEECH_INTERRUPTIBLE` | `false` | `true` lets the caller talk over the agent. |

The command line tools also read `SENT_BASE_URL` (a different Sent API address, such as the stand-in) and `AGENT_NAME`. The app does not.

## Adapting it

### A different customers source

Set `CUSTOMERS_FILE` to a JSON file, or `CUSTOMERS_JSON` to the same array inline for a host that has no file system. When it is set, the customers come from it and the demo accounts are not loaded. Each entry has `accountNumber` (8 digits), `name`, `phone` (E.164), `plan`, `outageArea`, `balanceDue` (a string such as `"42.50"`) and an optional `outageActive` boolean. `customers.example.json` shows the shape. A wrong file stops the app at startup with an error that names the file, the entry and the field, and holds no phone number. A customer that is in the database but not in the file becomes inactive: no lookup finds it, and its row stays in the database. Inactive rows give up their phone and account number, so a number can move to another account. For a live source, replace the loader in `src/customers.ts` and keep the shape of `CustomerRecord`. Keep the rule that a text goes to the stored number of the account and nowhere else: the text service has no parameter for a number, and a new source should not add one.

### New link kinds

Add an entry to `LINK_KINDS` in `src/links.ts` with a path, what it needs (`account` or `verified`), a spoken phrase and a label for the text. The tool schema, the prompt checks and the rules in code read that table, so the new kind appears in `send_link`. Add a test that a `verified` kind is refused before verification.

### A different company

Set `BUSINESS_NAME` and `LINK_BASE_URL`. Edit `src/prompt.ts` for the scope and the wording, `templates/*.json` for the text bodies, and the customers file. Keep the template variable names in `src/texts.ts` in step with the template files, then run `npm run setup:templates` and wait for approval.
