# FAQ

The README answers six common questions. These are the others.

## Texts and codes

**Why do texts only go to the number on file?**

Every text method takes a call id and a customer id, reads the number from the stored account and hands it to the messenger. No tool has a number argument, so a caller who says "text my other phone" cannot redirect anything. The code and the link both go to the phone that the account owner holds.

**Why does it ask for the account number and the mobile?**

Caller ID can be spoofed and a browser call has none, so it identifies nobody. Every call asks for the 8 digit account number, then the mobile on the account, and the server compares the last 10 digits with the stored mobile. Both are spoken, so they are not secrets. They only decide which account the code text goes to. The code text, sent to the number on file, is the real proof, and the bill link needs it.

**Can the agent tell me my account number or password?**

No. The agent never has them, and the server refuses the request before the model answers. The refusal is a fixed line. After three refusals in one call, the fourth ends the call and flags it. The line offers a transfer to support, and a yes right after it counts as the caller asking for support.

**Why does a browser call need headphones?**

The microphone hears the laptop speaker, so the agent can hear its own words as the caller. The app drops a transcript that only repeats the agent's last words, and by default the agent finishes its sentences (`SPEECH_INTERRUPTIBLE=false`). Headphones are the reliable fix.

**Why does it read the number back?**

Speech to text mishears digits, and a misheard account number would count as a mismatch or point at the wrong account. The server reads the account number back in full and the mobile as its last four digits, and the caller says yes or no. A no clears the number and asks again, and it does not count as a mismatch. The read back is spoken only and is never logged, stored or shown to the model.

**What happens after three mismatches?**

The call is locked, flagged and transferred to the support line. Each mismatch also counts against an hourly limit for the caller number and a global one, and a caller number already over the limit is locked before anything is compared. An unknown account and a wrong mobile give the same answer, so a caller cannot tell which one was wrong.

**What if the caller does not have the phone on the account?**

They cannot get a code, because it goes only to the number on file, so they cannot get the bill link. A caller who asks for a person is transferred to the support line.

**What if I forgot my account number?**

The call cannot go on without it, because the agent does not look one up or hint at one. The refusal line tells the caller the number is on their bill and in their account email, and offers a transfer to support.

**Can the agent send a link to a different number if the caller asks?**

No. The agent refuses and offers to transfer to support. The rule is in the text service, not in the prompt.

## Setup and testing

**How do I adapt it to another company?**

Set `BUSINESS_NAME` and `LINK_BASE_URL`. Edit the wording in `src/prompt.ts`, the bodies in `templates/`, and the customers file. Keep the template variable names in `src/texts.ts` in step with the template files, then run `npm run setup:templates` and wait for approval. To add a link kind, add an entry to `LINK_KINDS` in `src/links.ts`. See [Adapting it](features.md#adapting-it).

**How do I test without a real call?**

Run `npm run demo` for the dashboard with simulated calls, or `npm test` for the suite. Both use the stand-in for Sent in `scripts/mock-sent.ts`. Set `SENT_SANDBOX=true` against a real account to have Sent validate requests without delivering a text.

**Does it need a webhook?**

No. In always on mode the app polls Sent every few seconds for the status of texts that are not final. On Vercel there are no timers, so the status is read when the dashboard lists calls and after each call. A webhook is faster and is optional.

## Data

**Does it store transcripts?**

No. The app keeps a timeline of events per call: identified, code sent, code checked, link sent, transferred. Numbers are masked, any run of 5 or more digits in event details is replaced with `[digits]`, a code is stored only as an HMAC, and a text body is never stored.

## Deploy

**Why only one instance with SQLite?**

With SQLite, codes, attempts and limits are counted in one file, and two instances with separate files would each keep their own counts, so run one process. With Postgres the counts are shared, which is what serverless mode uses.

**Why are there two modes?**

An always on process lets the agent connect out to Sent and hold one connection, which needs no public address for calls. A serverless function cannot do that, so on Vercel Sent opens a signed WebSocket to the function for each call (`VOICE_MODE=serve`). Both modes run the same conversation, tools and rules.

**What does Vercel need?**

Postgres, because a function has no disk (the button adds a Neon store that creates `DATABASE_URL`). The production domain of the project in the agent's address, because Sent cannot pass the sign in page that Vercel puts in front of deployment links. And `CUSTOMERS_JSON`, because there is no file for `CUSTOMERS_FILE`. See [docs/going-live.md](going-live.md#vercel).

## More limitations

- The bill page shows a made-up bill from the plan and the balance to anyone who holds the signed link until it expires. For real use `LINK_BASE_URL` must point at a site you control. That site should check the token the same way or ask this app, and add its own checks.
- A forwarded or shared bill link works until it expires (`LINK_TTL_MINUTES`).
- A laptop speaker can be heard by the microphone in a browser call. The app drops a transcript that only repeats the agent, but headphones are the reliable fix.
- The demo customers are fictional. A real end to end call needs a customers file with your own number.
- Serverless mode needs Postgres, a production domain and `CUSTOMERS_JSON`. A call ends before the function limit (`MAX_CALL_SECONDS` defaults to 270 on Vercel), and the first call after a quiet period may hit a cold start.
- The code proves possession of the phone the number on file belongs to, and nothing more. It does not defend against SIM swap or a recycled number.
