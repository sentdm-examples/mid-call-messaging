<p align="center">
  <img src="docs/banner.svg" alt="Mid-call messaging: a voice agent that texts a verification code and a link during the call" width="100%">
</p>

# Mid-call messaging

A Sent voice agent for a fictional fiber internet company, Brightline Fiber. The agent asks the caller for an account number and the mobile on the account, texts a 6 digit code to the number on file, and texts a bill link only after the caller reads the code back. The server captures and checks every spoken digit, so the model never sees them, and the rules that protect the account live in code. It runs always on (Docker, Render, local) or serverless on Vercel.

<p>
  <a href="https://github.com/sentdm-examples/mid-call-messaging/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/sentdm-examples/mid-call-messaging/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="@sentdm/voice-agents 0.2.0" src="https://img.shields.io/badge/%40sentdm%2Fvoice--agents-0.2.0-266df0.svg">
  <img alt="@sentdm/sentdm 0.55.0" src="https://img.shields.io/badge/%40sentdm%2Fsentdm-0.55.0-266df0.svg">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green.svg">
</p>

Key Sent integration files:

- [`src/agent.ts`](src/agent.ts) connects with the Voice Agents SDK, runs one conversation per call and handles transfer and hangup.
- [`src/voice-server.ts`](src/voice-server.ts) accepts the WebSocket that Sent opens for each call in serverless mode, and checks its signed handshake.
- [`src/messenger.ts`](src/messenger.ts) is the only file that imports `@sentdm/sentdm`. It sends template messages and reads their status.
- [`src/texts.ts`](src/texts.ts) sends the code and the link to the number on file, under the limits and with idempotency keys.
- [`src/tools.ts`](src/tools.ts) defines the four agent tools and the call state rules.
- [`src/conversation.ts`](src/conversation.ts) runs the turns and captures the digits the caller says without passing them to the model.
- [`src/status-poller.ts`](src/status-poller.ts) reads the delivery status of each text from Sent, so status works without a webhook.
- [`scripts/commands.ts`](scripts/commands.ts) holds the setup commands: agent, number, templates, webhook and `doctor`.

**Contents:** [The problem](#the-problem) · [How a call goes](#how-a-call-goes) · [Rules enforced in code](#rules-enforced-in-code) · [Quick start](#quick-start) · [Deploy](#deploy) · [Screenshots](#screenshots) · [Configuration](#configuration) · [Project layout](#project-layout) · [API](#api) · [Testing](#testing) · [Limitations](#limitations) · [FAQ](#faq)

## The problem

Anyone can dial a support line and say a name, so a phone agent that texts links needs to know who it is talking to.

| Problem | What this repo does |
| --- | --- |
| The caller may not hold the account | Every call asks for the account number and the mobile. A bill link also needs a code texted to the number on file |
| A model can be talked into sending anything | The model picks a link kind from a fixed list, never an address or a number |
| Spoken digits can leak | The server captures the account number, the mobile and the code. The model, the database and the logs never see them |
| A bill link can be forwarded | The link is signed and expires after `LINK_TTL_MINUTES` (30 by default) |
| Guessing and spamming | 3 mismatches or 3 wrong code reads lock the call, and limits apply per call and per number per hour |
| Transcripts are sensitive | None is stored. A timeline of events keeps masked numbers |

## How a call goes

![Sequence of one call](docs/flow.svg)

1. The caller dials a Sent number or starts a browser call. The agent says it is an AI and asks for the account number.
2. The server captures the digits, reads the account number back, and the caller says yes or no.
3. The same for the mobile, read back as its last four digits. The server then compares the last 10 digits with the stored mobile.
4. The outage link needs only a matched account. `send_link` texts it to the number on file.
5. For the bill link, `send_verification_code` texts a code to the number on file and the call waits for it.
6. The caller reads the code aloud. The server checks it and tells the model only right, wrong, expired or incomplete.
7. After a correct code, `send_link` texts a signed bill link that opens a sample bill, with no login.
8. Three mismatches or three wrong code reads lock the call, flag it and transfer it to `SUPPORT_LINE_NUMBER`.

## Rules enforced in code

- Texts go only to the number on file for the account. No tool and no text method takes a phone number.
- The bill link is refused until the call is verified, whatever the model asks for.
- A code is 6 digits, stored only as an HMAC, valid for 5 minutes, checked in constant time, with 3 wrong reads per call.
- The account number, the mobile and the code are captured on the server and never reach the model, the logs or the store.
- A request for an account number or a password is refused by the server. The fourth request ends the call.
- The app stores a timeline of events with masked numbers and no transcript.

[docs/features.md](docs/features.md) has the tools, states, limits and timeline events. [docs/security.md](docs/security.md) has the reasoning.

## Quick start

Needs Node 22.13 or newer.

```bash
git clone https://github.com/sentdm-examples/mid-call-messaging.git
cd mid-call-messaging
npm install
npm run demo
```

The demo runs the real app against a Sent stand-in with a scripted model, plays three finished calls, and prints a localhost address and a password. Nothing leaves the computer and no key is needed.

For a real account, which needs phone calls enabled, a voice number and a model key, set `SENT_DM_API_KEY`, `LLM_API_KEY` and `SUPPORT_LINE_NUMBER` in `.env`, then run in this order:

```bash
cp .env.example .env
npm run setup:agent       # creates the agent, saves SENT_VOICE_AGENT_ID
npm run setup:number -- bind +14155550100
npm run setup:templates   # account_link and verification_code
npm run setup:webhook -- register https://your-address.example.com   # optional
npm run doctor            # checks the account, sends nothing
npm start                 # port 8080
```

The demo accounts have fictional numbers, so a real call needs a customers file with your own phone. [docs/going-live.md](docs/going-live.md) has every step.

## Deploy

<p align="center">
  <a href="https://render.com/deploy?repo=https://github.com/sentdm-examples/mid-call-messaging"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render"></a>
  <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmid-call-messaging&env=SENT_DM_API_KEY%2CSENT_VOICE_AGENT_ID%2CSENT_VOICE_SIGNING_SECRET%2CSUPPORT_LINE_NUMBER%2CLLM_API_KEY%2CADMIN_PASSWORD%2CSESSION_SECRET%2CCUSTOMERS_JSON&envDescription=The%20Sent%20key%2C%20the%20agent%20id%20and%20signing%20secret%20from%20agent%20create%2C%20the%20support%20line%2C%20a%20model%20key%2C%20two%20secrets%20and%20the%20customers%20as%20JSON&envLink=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmid-call-messaging%2Fblob%2Fmain%2Fdocs%2Fgoing-live.md%23vercel&project-name=mid-call-messaging&repository-name=mid-call-messaging&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%7D%5D"><img src="https://vercel.com/button" alt="Deploy with Vercel"></a>
</p>

| | Always on | Serverless |
| --- | --- | --- |
| Where | Docker, Render, local | Vercel |
| `VOICE_MODE` | `connect`, the default | `serve` |
| Connection | The agent connects out to Sent | Sent opens a signed WebSocket to `/voice/ws` per call |
| Database | SQLite or Postgres, one instance with SQLite | Postgres |

```bash
docker build -t mid-call-messaging .
docker run --env-file .env -p 8080:8080 -v mid-call-data:/app/data mid-call-messaging
```

The steps for Docker, Render and Vercel are in [docs/going-live.md](docs/going-live.md#deploying).

## Screenshots

These come from `npm run demo`. The accounts, numbers, calls and model are simulated.

<p align="center">
  <img src="docs/demo.gif" alt="A walk through the dashboard of npm run demo: overview, calls, a verified call and a locked call" width="800">
</p>

<table>
  <tr>
    <td width="33%"><img src="docs/screenshots/overview.png" alt="Overview with counts of calls, verified codes, transfers and texts"></td>
    <td width="33%"><img src="docs/screenshots/call-verified.png" alt="A verified call timeline: identity checked, code sent, code checked, link sent"></td>
    <td width="33%"><img src="docs/screenshots/call-locked.png" alt="A locked call timeline after three wrong codes, ending in a transfer"></td>
  </tr>
  <tr>
    <td>Counts for calls, codes and texts.</td>
    <td>A verified call, with the status of each text.</td>
    <td>Three wrong codes, a flag and a transfer.</td>
  </tr>
</table>

## Configuration

Every setting is an environment variable. [.env.example](.env.example) lists them with defaults, and [docs/features.md](docs/features.md#configuration-reference) explains all of them. These are the ones a first run needs.

| Variable | Meaning |
| --- | --- |
| `SENT_DM_API_KEY` | The Sent API key. |
| `SENT_VOICE_AGENT_ID` | The agent that `setup:agent` creates and saves. |
| `LLM_PROVIDER`, `LLM_API_KEY` | `anthropic`, or `openai` for any compatible endpoint, and its key. |
| `SUPPORT_LINE_NUMBER` | The number a call is transferred to, in international format. |
| `BUSINESS_NAME` | The company the agent speaks for. `Brightline Fiber` by default. |
| `PUBLIC_BASE_URL` | The address people reach this app at. `LINK_BASE_URL` defaults to its `/help` pages. |
| `LINK_TTL_MINUTES` | How long the bill link stays valid. 30 by default. |
| `ADMIN_PASSWORD`, `SESSION_SECRET` | Lock the dashboard. Required unless `HTTP_HOST` is loopback. |
| `VOICE_MODE` | `connect` (the default) or `serve` for Vercel. |
| `DATABASE_URL` | A `postgres://` address. Required on Vercel. SQLite at `DATABASE_PATH` otherwise. |
| `CUSTOMERS_FILE`, `CUSTOMERS_JSON` | Customers that replace the demo accounts, as a file or inline JSON. |
| `WEBHOOK_SECRET` | Optional. Delivery status works without a webhook. |

## Project layout

```text
mid-call-messaging/
├── .github/             CI, CodeQL and dependency updates
├── api/                 Vercel function entry
├── docs/                Features, security, going live, FAQ, images
├── scripts/             Setup commands, stand-in for Sent, demo, build
│   └── commands.ts      agent, number, templates, webhook, doctor
├── src/                 The app
│   ├── agent.ts         Voice Agents SDK wiring
│   ├── conversation.ts  One call: turns, tools, digit capture
│   ├── messenger.ts     The one file that imports @sentdm/sentdm
│   ├── texts.ts         Sends the code and the link under the rules
│   ├── tools.ts         The agent tools and the state rules
│   └── voice-server.ts  WebSocket server for serverless mode
├── templates/           Text template definitions
├── tests/               Tests with a scripted model and the Sent stand-in
├── ui/                  Dashboard, sample pages, browser call page
├── .env.example         Every setting with its default
├── package.json         Scripts and dependencies
└── README.md            This file
```

The full tree and the full route table are in [docs/project-layout.md](docs/project-layout.md).

## API

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Liveness. |
| `POST /webhooks/sent` | Optional signed Sent message events. |
| `GET /voice/ws` | WebSocket that Sent opens per call in serverless mode. Needs the signed handshake. |
| `GET /help/outage` | Public sample outage page. |
| `GET /help/billing?t=<token>` | Sample bill, only for a valid unexpired token. Any other token gets a 410 page. |
| `GET /`, `GET /login` | The dashboard and its sign in page. |
| `POST /api/login`, `POST /api/logout` | Start and end the admin session. |
| `GET /api/admin/summary` | Counts of calls, codes, links and texts. |
| `GET /api/admin/calls`, `GET /api/admin/calls/{id}` | Calls, and one call with its timeline and texts. |
| `GET /api/admin/readiness` | The readiness checks. |
| `GET /api/admin/web-call`, `POST /api/admin/web-call/token` | Browser call availability and a short-lived voice token. |

No route sends a text. Routes under `/api/admin` need the admin session. The other routes are in [docs/project-layout.md](docs/project-layout.md#api-routes).

## Testing

```bash
npm test
TEST_DATABASE_URL=postgresql://localhost/mid_call_test npm test
```

`npm test` reports 837 tests on SQLite (836 pass, 1 skipped) and needs no Sent key or model key. With `TEST_DATABASE_URL` set to a throwaway Postgres database the same suite runs there, and CI runs both. `npm run check` adds the typecheck, lint, prose check and audit.

## Limitations

- The pages at `/help` are samples. A real site must check the signed token itself and add its own checks.
- The account number and the mobile are spoken, so they are not secrets. The code text is the real proof.
- One instance with SQLite. Serverless mode needs Postgres, a production domain and `CUSTOMERS_JSON`.
- The verification template may need a dashboard submission.
- The app never deletes calls, events or texts.

## FAQ

**Why does the agent ask for the account number and the mobile, and read them back?**

Caller ID can be spoofed and a browser call has none, so it identifies nobody. The server compares the last 10 digits of the mobile with the stored one, and reads each number back because speech to text mishears digits. A no clears the number and asks again, and it does not count as a mismatch.

**Why does the model never see the digits or the code?**

A model can be asked, tricked or logged. The conversation reads the digits out of what the caller said and checks them on the server, and the model gets only a short note such as right or wrong. Sent still hears the digits, because speech to text runs there.

**Can the agent tell me my account number or a password?**

No. The agent never has them, and the server refuses the request with a fixed line before the model answers. After three refusals the fourth request ends the call.

**Why are there two deploy modes, and what does Vercel need?**

An always on process lets the agent connect out to Sent. A serverless function cannot hold that connection, so on Vercel Sent opens a signed WebSocket per call. Vercel needs Postgres, the production domain in the agent's address, and `CUSTOMERS_JSON`, see [docs/going-live.md](docs/going-live.md#vercel).

**Why may the verification template need a dashboard submission?**

Sent requires a code text to use an AUTHENTICATION template, and submitting one through the API returned a validation error with no detail in testing. Submit the saved draft in the Sent dashboard, or set `TEMPLATE_VERIFICATION_CODE` and `VERIFICATION_PARAM` to an approved OTP template. [docs/going-live.md](docs/going-live.md#templates) has the details.

**Why use headphones for a browser call?**

The microphone hears the laptop speaker, so the agent can hear its own words as the caller. The app drops a transcript that only repeats the agent, and headphones are the reliable fix.

More: [all FAQ answers](docs/faq.md), [project layout](docs/project-layout.md), [features](docs/features.md), [security](docs/security.md), [going live](docs/going-live.md), [contributing](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE). Copyright Sent.
