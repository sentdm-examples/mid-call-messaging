# Going live

Run `npm run doctor` after each step. It tests the real account and says what is missing. It dials nothing and sends nothing.

## Setup order

1. Create a Sent API key at https://app.sent.dm/dashboard/api-keys and set `SENT_DM_API_KEY`.
2. Email support@sent.dm to enable phone calls for the account. Until then an agent can be created, but Sent answers `403` when the app connects.
3. Set `SUPPORT_LINE_NUMBER` to the phone the agent transfers to, in international format, and `LLM_API_KEY` for the model provider.
4. Run `npm run setup:agent`. It creates a text agent with the tools `hangup` and `transfer`, the support line as the only transfer target and as the fallback, and the call limits. It writes `SENT_VOICE_AGENT_ID` to `.env`.
5. Turn calls on for a voice number in the Sent dashboard, then run `npm run setup:number -- bind <number>`. Leave the number's callback URL empty. Sent reads `routes_to` as `agent_pending` first, and calls follow the change within about an hour, so bind early.
6. Run `npm run setup:templates`. See [Templates](#templates) below.
7. Start the app, put it behind HTTPS, and run `npm run setup:webhook -- register https://your-address`. It subscribes to `message` events and saves `WEBHOOK_SECRET` to `.env`. Add that value to the deployed environment too.
8. Run `npm run doctor` until it says `Ready for calls`.
9. Register 10DLC for texts to US phones.

`TRUST_PROXY` must be `true`, `false` or a whole number of proxy hops. Any other value stops startup.

Set `ADMIN_PASSWORD` (at least 10 characters) and `SESSION_SECRET` (at least 16 random characters) before the app listens on any address other than loopback. The app refuses to start without them.

## Templates

Two templates are defined in `templates/`.

- `account_link` is a UTILITY template. Sent accepted it for review and approved it on 2026-12-10.
- `verification_code` is an AUTHENTICATION template. Sent requires exactly one text variable and an `authenticationConfig`. The `sms` and `whatsapp` pair in the file matches an OTP template that the test account already had approved.

A UTILITY template that carries a code was rejected automatically within seconds, so the code cannot go out as a utility text. It has to be an authentication template.

Submitting a new AUTHENTICATION template through the API returned `400 VALIDATION_001` with no detail, every time, on 2026-12-10. The draft is saved. There are two ways on:

- Open the draft in the Sent dashboard and submit it for review there.
- Or set `TEMPLATE_VERIFICATION_CODE` to the name of an OTP template that is already approved, and `VERIFICATION_PARAM` to the name of its one variable. The app then sends the code under that template and `templates` does not need to create it.

The variable name must match the template. `VERIFICATION_PARAM` defaults to `code`. On 2026-12-10 the account's existing approved OTP template ("OTP Verification Message") rejected a send that named the variable `verificationCode`, with `VALIDATION_004: A required field is missing: 'code' is required`. Sent reports a wrong variable name as `VALIDATION_004`, so set `VERIFICATION_PARAM` to the exact name in the template.

The SDK retries a template create that timed out, and one retry created a duplicate. Every create now carries an idempotency key. A template that Sent rejected stays rejected: fix the file and run `npm run setup:templates -- --replace-rejected`, or choose another name.

Texts that use a template are blocked until Sent approves it. `doctor` shows each template's status.

## Proving a call end to end

The built in customers have fictional numbers in the 555 01xx block, so a real text never reaches a phone. A customers file fixes that. To prove the whole path with your own phone:

1. Copy `customers.example.json` to `customers.json` (ignored by git and by the Docker build), put your own phone in E.164 format in one entry, and set `CUSTOMERS_FILE=customers.json`. The file holds phone numbers, so never commit it. A customer missing from the file becomes inactive, and its row stays in the database.
2. Start the app and call the bound number from any phone, or use the browser call page with headphones. Caller ID does not matter. When asked, say the 8 digit account number of that entry, then the mobile number of that entry.
3. Ask about your bill. A code arrives by text at the number on file, which is your phone. Read it aloud. The agent then texts the bill link.
4. Open the dashboard. The call shows the timeline (identity step, identity checked, identified, code sent, code checked, link sent) and the status of each text. With the webhook registered, the status moves from `accepted` to `delivered`.
5. Repeat the call, read three wrong codes, and check that the call is transferred and flagged. Repeat once more with a wrong mobile three times to check the same result.

With `SENT_SANDBOX=true`, Sent accepts the requests and delivers nothing, which tests the wiring without a text.

The browser call page on the dashboard places a call with no phone caller. The caller says the account number and the mobile like anyone else, so a browser test needs a `customers.json` entry with the tester's own phone. A laptop speaker can be heard by the microphone, and the app drops a transcript that only repeats the agent's last words, but headphones are the reliable fix.

## Running on your computer

- Delivery status needs no webhook. The app polls Sent for every text that is not final, so a text moves from `accepted` to `delivered` in the dashboard on its own. A webhook is optional and faster.
- Links on loopback open only on the same computer. With the default setup the link in the text points at an address that opens nothing. To open links on a phone, start a tunnel to the app, for example `cloudflared tunnel --url http://127.0.0.1:8080` or `ngrok http 8080`, then set `PUBLIC_BASE_URL` to the https address it prints and restart. `LINK_BASE_URL` then becomes that address plus `/help`, which serves the sample pages. The 2026-12-10 run used `ngrok` this way for the dashboard and the browser call page. A link in a text was not opened on a phone.
- `doctor` and the dashboard readiness warn when the link host is an example address or loopback.

## Troubleshooting

The app logs one line per model turn, with digit runs removed:

```text
turn 3: model 840 ms, tools: send_link ok 410 ms, filler spoken, tool slow
```

It shows how long the model took (milliseconds under ten seconds, seconds above), each tool that ran with its result (`ok` or `error`) and time, and notes such as `empty answer, asked again`, `empty answer, fallback line spoken`, `filler spoken, model slow`, `answer dropped, the caller spoke first` and `model failed (kind)`. Server spoken lines are logged as `server line spoken: ...` or `fallback line spoken: ...`. No line holds a code, the digits a caller read or a transcript.

Every caller utterance also logs its size and the state of the call:

```text
heard: 6 words, correction=false, state=awaiting_account
capture account shape: d d d d n4 please crore
```

In a capture state (`awaiting_account`, `awaiting_mobile`, `awaiting_code`) a second line shows the shape of what the speech engine wrote. A digit word is `d`, a numeral is `n` and its length, and any other word is shown as letters only, at most 12 characters and 30 tokens. No digit value can appear, and nothing is stored, so a runner can see what was heard without a transcript.

In a confirming state (`confirming_account`, `confirming_mobile`) the line is `confirm account shape:` or `confirm mobile shape:` and shows how the answer to the read back was written, such as `yes` or `crore`. The read back itself is never logged: only `server line spoken: read back the account number` appears. A caller who keeps being read back and says no has used capture rounds, and after 12 the call is locked with `capture_failed`. A caller who keeps asking for an account number or a password is refused by a server line, logged as `server line spoken: declined a request for credentials`, and the fourth request ends the call.

When the agent keeps asking for the number, read the shape lines. Eight `d` or an `n8` means the speech engine wrote the digits and the problem is elsewhere. An odd word in the middle, such as `crore` for a number, shows a word the engine wrote in place of digits, and the digits behind it are lost. Several short `n` tokens (`n2 n2 n2 n2`) are fine, because digits add up across tokens. Many words and no `d` or `n` means the caller was not heard as digits at all, and the remedy is a quieter line or a headset.

The turn line can carry `promised an action without a tool, asked again`, which is the model nudge described in [features](features.md#model-nudge).

Two lines from the Voice Agents connection need a word:

- `no frame for N ms, closing` and `closed with 1006`: the Voice Agents watchdog closes a connection that gets no frame for three heartbeat intervals. The SDK then reconnects. A call that arrives while the connection is down is declined.
- A laptop that sleeps does exactly this. On 2026-12-10 a Mac entered Maintenance Sleep repeatedly, calls were declined, and running `caffeinate` fixed it. Run the agent on an always on host.

If a code text fails with `VALIDATION_004`, the variable name does not match the template. See [Templates](#templates).

## Choosing a model

The agent depends on the model calling a tool in the same reply as the words that announce it, and on not inventing the outcome of a check. In a real run on 2026-12-10 a small model (`gpt-4o-mini`) skipped tools and invented verdicts. The run that followed used `openai/gpt-4.1` through OpenRouter (`LLM_PROVIDER=openai`, `LLM_BASE_URL=https://openrouter.ai/api/v1`, `LLM_MODEL=openai/gpt-4.1`). Use a stronger model than the default for openai. The rules in code do not depend on the model, but a weak model makes the call feel broken. This says nothing about a call having worked: no end to end call is claimed here.

## Costs

- Each call minute is billed by Sent, and each text is billed per message. The dashboard shows the price Sent reports for each text once the webhook delivers it.
- A verified bill link costs two texts, one code and one link.
- Each caller turn is one request to the language model, plus one more for each tool the model uses. Token prices depend on your provider.
- The limits in the [features](features.md#limits) table cap what one call or one account can spend on texts.

## Deploying

There are two ways to run it.

- Always on (`VOICE_MODE=connect`, the default): one process. The agent connects out to Sent and holds that connection for as long as the app runs, so it needs no public address for calls. The dashboard and the webhook do need one. Use Docker, Render or a local machine. Run one instance with SQLite.
- Serverless (`VOICE_MODE=serve`): Sent opens a WebSocket to `wss://YOUR-DOMAIN/voice/ws` for each call. Vercel Functions serve WebSockets, generally available since 2026-10-20. See [Vercel](#vercel).

### Docker

```bash
docker build -t mid-call-messaging .
docker run --env-file .env -p 8080:8080 -v mid-call-data:/app/data mid-call-messaging
```

- The image sets `HTTP_HOST=0.0.0.0`, so `ADMIN_PASSWORD` and `SESSION_SECRET` are required.
- The volume at `/app/data` keeps the SQLite file (`DATABASE_PATH=/app/data/app.db`). The entrypoint fixes its ownership and then runs the app as the unprivileged `node` user.
- The install uses `npm ci` and needs the dev dependency `tsx`, which runs the app. `better-sqlite3` downloads a prebuilt binary for linux on x64 and arm64. The first build stage also has `python3`, `make` and `g++`, so a platform without a prebuilt binary builds it. Those tools are not in the final image.
- The healthcheck requests `/healthz` every 30 seconds. `curl http://localhost:8080/healthz` checks it by hand.
- Stopping the container closes the agent's connection, and a live call then follows the agent fallback.

### Render

`render.yaml` describes a web service with a 1 GB disk at `/app/data`, the health check on `/healthz`, `HTTP_HOST=0.0.0.0` and `TRUST_PROXY=1`. The secrets are marked `sync: false`, so Render asks for them in the dashboard: `SENT_DM_API_KEY`, `SENT_VOICE_AGENT_ID`, `LLM_API_KEY`, `ADMIN_PASSWORD`, `SESSION_SECRET`, `WEBHOOK_SECRET` and `SUPPORT_LINE_NUMBER`. A disk needs a paid plan, and it ties the service to one instance.

## Vercel

On Vercel the app runs as one function in serve mode. Sent opens one WebSocket per call, signed with the agent's signing secret, and the function holds it until the call ends. A function has no persistent disk, so it needs Postgres, and no file system for a customers file.

A deployment of this repository to Vercel with a Neon Postgres database was checked on 2026-12-10: the health check, the dashboard sign in, the readiness report and `doctor` in serve mode passed, and an unsigned WebSocket upgrade was refused by the app with a 401. No call has been placed through it yet. See [What has been verified](#what-has-been-verified).

Setup order:

1. Create a Postgres database (the Storage tab of the project, or any provider) and keep its `postgres://` address. Put the database and the function in the same region. The app creates its schema on first connect.
2. Pick the production domain of the project (Settings, Domains, the address ending in `.vercel.app` or your own). Use it and not the link of a single deployment: Vercel puts a sign in page in front of deployment links that Sent cannot pass.
3. On your own computer, with `SENT_DM_API_KEY`, `SUPPORT_LINE_NUMBER` and `LLM_API_KEY` in `.env`, run `npm run cli -- agent create --websocket-url wss://YOUR-DOMAIN/voice/ws`. It writes `SENT_VOICE_AGENT_ID` and `SENT_VOICE_SIGNING_SECRET` to `.env` and does not print the secret, which Sent shows once. `agent rotate-secret` makes a new one.
4. Set these in the Vercel project: `DATABASE_URL`, `SENT_VOICE_AGENT_ID`, `SENT_VOICE_SIGNING_SECRET`, `SENT_DM_API_KEY`, `LLM_API_KEY` (and `LLM_PROVIDER`, `LLM_MODEL` or `LLM_BASE_URL` if you changed them), `SUPPORT_LINE_NUMBER`, `ADMIN_PASSWORD` (at least 10 characters), `SESSION_SECRET` (at least 16 random characters) and `CUSTOMERS_JSON`, the customers as an inline JSON array in the format of `customers.example.json`. `CUSTOMERS_JSON` holds phone numbers, so set it in the project and never commit it.
5. Deploy, with the button below or from the Vercel dashboard. The build runs `npm run build:vercel`, which bundles the app to `dist/vercel.mjs`, and `api/server.js` re-exports it. `vercel.json` sends every path to that function and sets `maxDuration` to `max`, the longest your plan allows. The function entry sets defaults unless you set them: `VOICE_MODE=serve`, `TRUST_PROXY=1`, `HTTP_HOST=0.0.0.0`, `PUBLIC_BASE_URL` from `VERCEL_PROJECT_PRODUCTION_URL`, and `MAX_CALL_SECONDS=270`. `DATABASE_POOL_MAX` is 3 by default.
6. Bind the number: `npm run setup:number -- bind <number>`. A new binding can take up to an hour.
7. Run `npm run doctor` with `VOICE_MODE=serve`, `SENT_VOICE_SIGNING_SECRET` and `PUBLIC_BASE_URL=https://YOUR-DOMAIN` in the local `.env`. It checks that the agent has a public `wss` address ending in `/voice/ws`, that the signing secret is set, that the templates are approved and that `/healthz` answers. It warns when the agent host differs from `PUBLIC_BASE_URL`.
8. Optional: register the webhook with `npm run setup:webhook -- register https://YOUR-DOMAIN` and add `WEBHOOK_SECRET` to the project. Delivery status works without it.

There are no timers on Vercel. The dashboard reads text status from Sent when it lists calls (capped at 3 seconds), and the app reads it again after each call at 2, 5 and 10 seconds. A call is limited by the function's maximum duration, so keep `MAX_CALL_SECONDS` below it. The default of 270 seconds leaves room, and the agent registered at Sent takes the same limit from `agent create`. The limit of your plan is set by Vercel, so check it.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmid-call-messaging&env=DATABASE_URL%2CSENT_DM_API_KEY%2CSENT_VOICE_AGENT_ID%2CSENT_VOICE_SIGNING_SECRET%2CLLM_API_KEY%2CSUPPORT_LINE_NUMBER%2CADMIN_PASSWORD%2CSESSION_SECRET%2CCUSTOMERS_JSON&project-name=mid-call-messaging&repository-name=mid-call-messaging)

The button asks for the variables in step 4. Create the agent first, because step 3 gives two of them.

Troubleshooting on Vercel:

- A `503` JSON answer names the setting that is wrong or missing, for example `DATABASE_URL` or `SENT_VOICE_SIGNING_SECRET`. The entry refuses SQLite and `VOICE_MODE=connect` the same way. The details are in the function log, and a failed start is retried after about 5 seconds, so a fixed setting takes effect on the next request once the project has the new value deployed.
- A `401` on the handshake means the signing secret in the project does not match the agent's. Check `SENT_VOICE_SIGNING_SECRET`, or run `agent rotate-secret` and update the project.
- A `403` means the agent id in the handshake is not `SENT_VOICE_AGENT_ID`.
- Calls that never reach the app while the dashboard works: the agent's address points at a deployment link, which Vercel's protection page blocks. Run `agent update --websocket-url wss://YOUR-DOMAIN/voice/ws` with the production domain.
- Cold start: a function that has been idle needs a moment to start, and Sent gives up on a connection that is not accepted in time, after which the call follows the agent's fallback number. The first call after a quiet period is the risk.

## What has been verified

Dated 2026-12-10. Add a line here for each real run, with its date.

- The test suite passes against the stand-in for Sent in `scripts/mock-sent.ts`, which speaks the Voice Agents protocol and the REST calls this app uses. It does not prove how Sent itself behaves.
- The template facts above come from real submissions on 2026-12-10.
- **A real browser call.** The call was placed from the dashboard page to a Sent voice number bound to a new text agent, with a real model (`openai/gpt-4.1` through OpenRouter). The texts used the account's approved OTP template and the `account_link` template, and went only to a phone owned by the tester.
  - The caller said the account number and the mobile number. The mobile was heard in pieces at first (3, 6, 7 and then 9 of 10 digits), and two attempts did not match before the third matched.
  - The code text was delivered at a price of 0.0439. The caller read the code back and it was accepted.
  - The bill link text was delivered at a price of 0.0878. The agent then ended the call. The call lasted about three minutes.
- That call ran before the read back step and the credential request refusal were added. Those two are covered by the test suite only.
- Earlier real calls that day found five problems, which are fixed and have tests: a wrong template variable name (Sent answered `VALIDATION_004`), a missing model endpoint setting, a laptop that went to sleep and dropped the agent connection so calls were declined, an echo filter that dropped plain requests, and a small model that skipped its tools.
- The dashboard sign in, the readiness page and the sample help pages were reached through a public tunnel with a real session cookie.
- The Docker image was built and ran healthy with placeholder settings. The agent was refused by Sent with a 401 for the placeholder key, and the dashboard stayed up as designed.
- The Vercel deployment (production domain, Neon Postgres, the sensitive variables set in the project) answered `/healthz`, signed in to the dashboard, showed every readiness item as OK, and passed `doctor` with `VOICE_MODE=serve`. A WebSocket client without a signature reached the app through Vercel and was refused with `401 {"error":"Refused."}`, which shows the upgrade is passed to the function.

Not verified: a call through the Vercel deployment, the read back and the credential refusal on a live call, a phone call to the number (only browser calls were tried), the delivery webhook (the run used polling), and Render.

## Known gaps

- The verification template could not be created through the API. It needs a dashboard submission or an existing approved OTP template.
- Spoken numbers depend on the speech engine. The app reads back what it understood and logs only the shape of what it heard, so a caller with an unusual way of saying numbers may need several tries.
- The pages behind the links are samples. `/help/outage` is public and `/help/billing` shows a sample bill to a holder of a signed link that expires after `LINK_TTL_MINUTES`. Use your own site for real links.
- Calls, events and texts are never deleted by the app.
- One instance only when you use SQLite. Postgres is for serverless.
