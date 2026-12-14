# Project layout

The full tree of the repository. Generated and ignored folders such as `node_modules/`, `dist/` and `data/` are left out.

```text
mid-call-messaging/
├── .github/                    Workflows, CodeQL config and dependency updates
│   ├── workflows/              CI, CodeQL and dependency review
│   ├── codeql/                 CodeQL config, tests excluded
│   └── dependabot.yml          Dependency updates
├── api/                        Vercel function entry
│   └── server.js               Re-exports the bundle that build:vercel writes
├── docs/                       Features, security, going live, images
│   ├── screenshots/            Captures of npm run demo
│   ├── banner.svg              README banner
│   ├── flow.svg                Sequence of one call
│   ├── social-preview.svg      Repository social image
│   ├── demo.gif                Recording of npm run demo
│   ├── features.md             Modes, tools, states, limits, adapting
│   ├── going-live.md           Setup order, templates, deploy, Vercel
│   └── security.md             Threat model and what is stored
├── scripts/                    Setup commands, stand-in for Sent, demo and build
│   ├── cli.ts                  Entry for npm run cli
│   ├── commands.ts             agent, number, templates, webhook, doctor
│   ├── env-file.ts             Writes values to .env
│   ├── mock-sent.ts            Local stand-in for Sent, REST and Voice Agents
│   ├── demo.ts                 npm run demo
│   ├── demo-llm.ts             Scripted model for the demo
│   ├── seed-demo.ts            Plays three calls for the dashboard
│   ├── sign.ts                 Signs a webhook body, for tests and the demo
│   ├── build-vercel.ts         Bundles the app for Vercel
│   ├── lint-prose.ts           Prose check
│   └── tsconfig.json           Type settings for scripts
├── src/                        The app
│   ├── main.ts                 Starts the app from the environment
│   ├── app.ts                  Builds services, routes, agent and poller for both modes
│   ├── config.ts               Env parsing and validation
│   ├── services.ts             Builds the store, limits, messenger and model
│   ├── phone.ts                E.164 and masking
│   ├── store.ts                Store interface and shared types
│   ├── open-store.ts           Picks SQLite or Postgres
│   ├── sql-store.ts            Queries shared by both databases
│   ├── sqlite-store.ts         SQLite store
│   ├── postgres-store.ts       Postgres store
│   ├── customers.ts            Demo accounts and the account and mobile match
│   ├── verification.ts         Issues and checks codes
│   ├── links.ts                Link kinds, signed bill token, sample bill
│   ├── bill-page.ts            HTML of the sample bill page
│   ├── limits.ts               Per call and per number limits
│   ├── messenger-types.ts      What the app needs from Sent for texts
│   ├── messenger.ts            The one file that imports @sentdm/sentdm
│   ├── texts.ts                Sends the code and the link under the rules
│   ├── tools.ts                The agent tools and the state rules
│   ├── prompt.ts               Greeting and system prompt
│   ├── llm.ts                  Anthropic and OpenAI compatible clients
│   ├── conversation.ts         One call: turns, tools, digit capture, read back
│   ├── agent.ts                Voice Agents SDK wiring for connect mode
│   ├── voice-server.ts         WebSocket server for serve mode
│   ├── status-poller.ts        Reads the delivery status of texts from Sent
│   ├── api.ts                  Routes: dashboard API, webhook, bill page, browser call token
│   ├── auth.ts                 Admin login and session cookie
│   ├── signature.ts            Webhook and handshake signatures
│   ├── server.ts               HTTP server and static files
│   └── vercel.ts               Entry for the Vercel function
├── templates/                  The two template definitions
│   ├── account_link.json       UTILITY template for the link text
│   └── verification_code.json  AUTHENTICATION template for the code text
├── tests/                      Tests with a scripted model, the Sent stand-in and Postgres support
├── ui/                         Dashboard, sample pages and browser call page
│   ├── index.html              Dashboard
│   ├── login.html              Sign in page
│   ├── css/                    Styles
│   ├── js/                     Dashboard, calls, readiness and browser call modules
│   ├── help/                   Sample outage page
│   ├── fonts/                  Inter, with its license
│   └── vendor/                 Pinned @sentdm/voice-client bundle
├── .env.example                Every setting with its default
├── .vercelignore               Files that Vercel does not upload
├── biome.json                  Lint settings
├── CONTRIBUTING.md             Checks and rules for changes
├── customers.example.json      Shape of a customers file
├── docker-entrypoint.sh        Fixes volume ownership, runs as node
├── Dockerfile                  Image for Docker and Render
├── LICENSE                     MIT
├── package.json                Scripts and dependencies
├── README.md                   This file
├── render.yaml                 Render blueprint
├── SECURITY.md                 How to report a problem
├── tsconfig.json               Type settings
└── vercel.json                 Function settings and rewrite for Vercel
```

## API routes

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Liveness. |
| `POST /webhooks/sent` | Optional signed Sent message events. Updates the status of a text. |
| `GET /` and `GET /login` | The dashboard and its sign in page. |
| `GET /help/outage` | Public sample outage page. It is static and holds no personal data. |
| `GET /help/billing?t=<token>`, `GET /help/bill` | The sample bill. It shows a bill only for a valid, unexpired signed token, with no login, and answers any other token with the same 410 page. |
| `GET /voice/ws` | WebSocket upgrade that Sent opens for each call in serverless mode. It needs the signed handshake and answers a refusal before the upgrade. |
| `GET /api/config` | The business name and the sandbox flag. |
| `GET /api/session` | Whether a login is required and whether the browser is signed in. |
| `POST /api/login`, `POST /api/logout` | Start and end the admin session. |
| `GET /api/admin/summary` | Counts: calls, active calls, verified, transferred, flagged, codes, links and texts. |
| `GET /api/admin/calls`, `GET /api/admin/calls/{id}` | Calls, and one call with its timeline and texts. |
| `GET /api/admin/readiness` | The readiness checks. |
| `GET /api/admin/web-call` | Whether a browser call is possible and why not when it is not. |
| `POST /api/admin/web-call/token` | A short-lived voice token for the browser call, limited to 10 a minute. |
| `POST /api/admin/texts/{id}/refresh` | Reads the delivery status of one text from Sent now, without waiting for the poller. |

No route sends a text. Routes under `/api/admin` need the admin session.
