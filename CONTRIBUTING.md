# Contributing

## Setup

1. Install Node 22.13 or newer.
2. Run `npm install`.
3. Run `cp .env.example .env` and fill in your values.
4. Run `npm run dev`. It starts the app on port 8080 and restarts it when a file changes.

The app needs a Sent API key, a voice agent id and a language model key to start. To try it without any of them, run the tests, which use the local stand-in for Sent in `scripts/mock-sent.ts`.

## Checks

Run `npm run check` before you open a pull request. It runs the typecheck for the app, `scripts/` and `tests/`, the Biome lint, the prose check, `npm test` and `npm audit`. CI runs the same steps. `npm test` runs the tests in `tests/` against an in-memory SQLite database, a scripted language model and the stand-in for Sent, so it never calls the Sent API and needs no key.

The prose check (`npm run lint:prose`) fails on dashes, stock marketing words, "not just X but Y" phrasing, placeholder names and bold-label bullets. It is a local pattern check and not a statistical AI detector, so it catches the habits that make text read as machine-written. Add `lint-prose: ignore` to a line that has to stay as it is.

## Rules for changes

- A rule that protects the caller belongs in code, with a test, and not only in the prompt. The prompt explains a rule to the model. It does not enforce it.
- Test data is fictional: numbers in the 555 01xx block, made up names and `example.com` style domains. Never commit a real number or key.
- Nothing may log or store a verification code or the digits a caller reads back.

## Pull requests

- Make one change per pull request.
- Explain why the change is needed, not only what it does.
- Keep the existing style: strict TypeScript, no comments unless they are needed, and plain wording in docs and UI text.

## Reporting security issues

Open a private security advisory on GitHub. Do not file a public issue that contains credentials or phone numbers.
