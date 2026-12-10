import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { MockSent } from '../scripts/mock-sent';
import { adminFor, cli, cliEnv, envValue, scratchRoot, startMock, SUPPORT, VOICE_NUMBER } from './standin';

const MISSING_AGENT = 'agent_00000000-0000-4000-8000-0000000000ff';

describe('the CLI against the mock Sent', () => {
  let mock: MockSent;
  let scratch: ReturnType<typeof scratchRoot>;

  beforeEach(() => {
    scratch = scratchRoot();
  });

  afterEach(async () => {
    scratch.cleanup();
    await mock?.close();
  });

  const creates = () => mock.requests.filter((entry) => entry.method === 'POST' && entry.path === '/v3/templates').length;

  describe('templates', () => {
    it('creates each template once and skips them on the second run', async () => {
      mock = await startMock();
      const env = cliEnv(mock);

      const first = await cli(scratch.root, env, 'templates');
      assert.equal(first.code, 0, first.err);
      assert.deepEqual(mock.templates.map((t) => [t.name, t.status]).sort(), [['account_link', 'PENDING'], ['verification_code', 'PENDING']]);
      assert.equal(creates(), 2);

      const second = await cli(scratch.root, env, 'templates');
      assert.equal(second.code, 0, second.err);
      assert.equal(mock.templates.length, 2);
      assert.equal(creates(), 2, 'the second run created nothing');
      assert.match(second.out, /account_link: already exists with status pending, skipped/);
      assert.match(second.out, /verification_code: already exists with status pending, skipped/);
    });

    it('creates the template under the name the environment gives it', async () => {
      mock = await startMock();
      const result = await cli(scratch.root, cliEnv(mock, { TEMPLATE_VERIFICATION_CODE: 'my_otp' }), 'templates');
      assert.equal(result.code, 0, result.err);
      assert.deepEqual(mock.templates.map((t) => t.name).sort(), ['account_link', 'my_otp']);
    });

    it('gives the file name to a template when Sent derives the name from the content, and still does not duplicate', async () => {
      mock = await startMock({ ignoreTemplateNameOnCreate: true });
      const env = cliEnv(mock);
      await cli(scratch.root, env, 'templates');
      assert.deepEqual(mock.templates.map((t) => t.name).sort(), ['account_link', 'verification_code']);
      await cli(scratch.root, env, 'templates');
      assert.equal(mock.templates.length, 2);
      assert.equal(creates(), 2);
    });

    it('keeps the draft and says what to do when Sent refuses the review of the code template, then submits it later without a copy', async () => {
      mock = await startMock({ refuseAuthenticationReview: true });
      const env = cliEnv(mock);

      const first = await cli(scratch.root, env, 'templates');
      assert.equal(first.code, 1);
      assert.match(first.out, /verification_code: saved as a draft, but Sent refused to submit it for review: .*VALIDATION_001/);
      assert.match(first.out, /TEMPLATE_VERIFICATION_CODE/);
      assert.deepEqual(mock.templates.map((t) => [t.name, t.status]).sort(), [['account_link', 'PENDING'], ['verification_code', 'DRAFT']]);

      const second = await cli(scratch.root, env, 'templates');
      assert.equal(second.code, 1);
      assert.equal(mock.templates.length, 2, 'the draft was reused');
      assert.equal(creates(), 2);
    });

    it('replaces a rejected template only when asked', async () => {
      mock = await startMock({ review: (template) => (template.category === 'AUTHENTICATION' ? 'REJECTED' : 'PENDING') });
      const env = cliEnv(mock);
      await cli(scratch.root, env, 'templates');

      const plain = await cli(scratch.root, env, 'templates');
      assert.equal(plain.code, 1);
      assert.match(plain.out, /verification_code: Sent rejected it/);
      assert.equal(creates(), 2);

      const replaced = await cli(scratch.root, env, 'templates', '--replace-rejected');
      assert.match(replaced.out, /verification_code: the rejected copy was replaced/);
      assert.equal(creates(), 3);
      assert.equal(mock.templates.filter((t) => t.name === 'verification_code').length, 1);
    });
  });

  describe('agent, number and webhook', () => {
    beforeEach(async () => {
      mock = await startMock();
      mock.addOwnedNumber(VOICE_NUMBER);
    });

    it('creates a text agent that connects in, saves its id, and refuses a second one', async () => {
      const env = cliEnv(mock);
      const created = await cli(scratch.root, env, 'agent', 'create');
      assert.equal(created.code, 0, created.err);
      const id = envValue(scratch.root, 'SENT_VOICE_AGENT_ID');
      assert.match(id ?? '', /^agent_/);

      const [agent] = mock.agents;
      assert.equal(agent?.session_type, 'text');
      assert.equal(agent?.websocket_url, null);
      assert.deepEqual(agent?.tools, ['transfer', 'hangup']);
      assert.deepEqual(agent?.transfer_targets, [{ kind: 'number', value: SUPPORT }]);
      assert.deepEqual(agent?.fallback, { kind: 'number', value: SUPPORT });
      assert.ok(!created.out.includes(SUPPORT), 'numbers are masked in output');

      const again = await cli(scratch.root, env, 'agent', 'create');
      assert.equal(again.code, 1);
      assert.match(again.err, /already exists/);
      assert.equal(mock.agents.length, 1);
    });

    it('needs a support number before it creates an agent', async () => {
      const result = await cli(scratch.root, cliEnv(mock, { SUPPORT_LINE_NUMBER: '' }), 'agent', 'create');
      assert.equal(result.code, 1);
      assert.match(result.err, /SUPPORT_LINE_NUMBER is not set/);
      assert.equal(mock.agents.length, 0);
    });

    it('binds and unbinds a number, turning calls on for a number that has none, and lists it masked', async () => {
      const env = cliEnv(mock);
      await cli(scratch.root, env, 'agent', 'create');
      const bound = await cli(scratch.root, env, 'number', 'bind', VOICE_NUMBER);
      assert.equal(bound.code, 0, bound.err);
      assert.equal(mock.numbers[0]?.agent_id, mock.agents[0]?.id);
      assert.ok(!bound.out.includes(VOICE_NUMBER));

      const listed = await cli(scratch.root, env, 'number', 'list');
      assert.match(listed.out, /\+1415\*\*\*0199 {2}ACTIVE {2}routes to agent,/);
      assert.ok(!listed.out.includes(VOICE_NUMBER));

      const unbound = await cli(scratch.root, env, 'number', 'unbind', VOICE_NUMBER);
      assert.equal(unbound.code, 0, unbound.err);
      assert.equal(mock.numbers[0]?.agent_id, null);
    });

    it('deletes an agent only with --yes and only once no number points at it', async () => {
      const env = cliEnv(mock);
      await cli(scratch.root, env, 'agent', 'create');
      await cli(scratch.root, env, 'number', 'bind', VOICE_NUMBER);
      const agentEnv = cliEnv(mock, { SENT_VOICE_AGENT_ID: envValue(scratch.root, 'SENT_VOICE_AGENT_ID') ?? '' });

      const unconfirmed = await cli(scratch.root, agentEnv, 'agent', 'delete');
      assert.equal(unconfirmed.code, 1);
      assert.equal(mock.agents.length, 1);

      const inUse = await cli(scratch.root, agentEnv, 'agent', 'delete', '--yes');
      assert.equal(inUse.code, 1);
      assert.match(inUse.err, /CONFLICT_014/);
      assert.match(inUse.err, /number unbind/);

      await cli(scratch.root, agentEnv, 'number', 'unbind', VOICE_NUMBER);
      const deleted = await cli(scratch.root, agentEnv, 'agent', 'delete', '--yes');
      assert.equal(deleted.code, 0, deleted.err);
      assert.equal(mock.agents.length, 0);
    });

    it('registers a webhook once, saves the secret without printing it, and reports a failed test', async () => {
      const env = cliEnv(mock);
      const registered = await cli(scratch.root, env, 'webhook', 'register', 'https://127.0.0.1:9');
      assert.equal(registered.code, 0, registered.err);
      assert.equal(mock.webhooks[0]?.endpoint_url, 'https://127.0.0.1:9/webhooks/sent');
      const secret = envValue(scratch.root, 'WEBHOOK_SECRET');
      assert.equal(secret, mock.webhooks[0]?.signing_secret);
      assert.ok(secret && !registered.out.includes(secret));

      const again = await cli(scratch.root, env, 'webhook', 'register', 'https://127.0.0.1:9');
      assert.equal(again.code, 1);
      assert.equal(mock.webhooks.length, 1);

      const refused = await cli(scratch.root, env, 'webhook', 'register', 'http://127.0.0.1:9');
      assert.equal(refused.code, 2);

      // Nothing listens at that address, so the mock cannot deliver the test event.
      const unreachable = await cli(scratch.root, env, 'webhook', 'test');
      assert.equal(unreachable.code, 1);
      assert.match(unreachable.out, /could not deliver/);
    });

    describe('with a receiver', () => {
      let receiver: Server;
      const seen: Array<string | string[] | undefined> = [];

      beforeEach(async () => {
        seen.length = 0;
        receiver = createServer((req, res) => {
          seen.push(req.headers['webhook-signature']);
          req.resume();
          res.writeHead(200).end();
        });
        await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
      });

      afterEach(() => receiver.close());

      it('sends a signed test event to the registered address', async () => {
        const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhooks/sent`;
        await adminFor(mock).createWebhook({ name: 'Local', url, eventTypes: ['message'] });
        const result = await cli(scratch.root, cliEnv(mock), 'webhook', 'test');
        assert.equal(result.code, 0, result.out);
        assert.equal(seen.length, 1);
        assert.match(String(seen[0]), /^v1,/);
      });
    });
  });

  describe('doctor', () => {
    beforeEach(async () => {
      mock = await startMock();
      mock.addOwnedNumber(VOICE_NUMBER);
    });

    it('fails with a fix when the agent is missing', async () => {
      const result = await cli(scratch.root, cliEnv(mock, { SENT_VOICE_AGENT_ID: MISSING_AGENT }), 'doctor');
      assert.equal(result.code, 1);
      assert.match(result.out, /FAIL {4}Voice agent: The voice agent agent_[0-9a-f-]+ does not exist/);
      assert.match(result.out, /Fix: Run: npm run cli -- agent create/);
      assert.match(result.out, /SKIPPED {1,3}Number routes to the agent/);
      assert.match(result.out, /3 check\(s\) failed/);
    });

    it('fails and names the fix for each missing piece on an empty account', async () => {
      const result = await cli(scratch.root, cliEnv(mock, { SENT_VOICE_AGENT_ID: MISSING_AGENT }), 'doctor');
      assert.match(result.out, /Template verification_code: The template does not exist[^\n]*\n\s+Fix: Run: npm run cli -- templates/);
      assert.match(result.out, /WARN {4}Webhook:[^\n]*\n\s+Fix: Run: npm run cli -- webhook register/);
    });

    it('fails when the key is wrong, without checking anything else on Sent', async () => {
      const result = await cli(scratch.root, cliEnv(mock, { SENT_DM_API_KEY: 'sk_wrong', SENT_VOICE_AGENT_ID: MISSING_AGENT }), 'doctor');
      assert.equal(result.code, 1);
      assert.match(result.out, /FAIL {4}Sent API key:[^\n]*\n\s+Fix: Check SENT_DM_API_KEY/);
      assert.match(result.out, /SKIPPED {1,3}Voice agent: Not checked because Sent could not be reached/);
    });

    it('fails when the language model key is missing', async () => {
      const result = await cli(scratch.root, cliEnv(mock, { LLM_API_KEY: '', SENT_VOICE_AGENT_ID: MISSING_AGENT }), 'doctor');
      assert.match(result.out, /FAIL {4}Language model key: LLM_API_KEY is not set/);
      assert.match(result.out, /FAIL {4}Configuration:[^\n]*\n[^\n]*LLM_API_KEY is not set/);
    });

    async function completeSetup(): Promise<NodeJS.ProcessEnv> {
      const setup = cliEnv(mock);
      for (const args of [['agent', 'create'], ['number', 'bind', VOICE_NUMBER], ['templates'], ['webhook', 'register', 'https://calls.example.org']]) {
        const step = await cli(scratch.root, setup, ...args);
        assert.equal(step.code, 0, `${args.join(' ')}: ${step.err}`);
      }
      mock.setTemplateStatus('verification_code', 'APPROVED');
      mock.setTemplateStatus('account_link', 'APPROVED');
      return cliEnv(mock, {
        SENT_VOICE_AGENT_ID: envValue(scratch.root, 'SENT_VOICE_AGENT_ID') ?? '',
        WEBHOOK_SECRET: envValue(scratch.root, 'WEBHOOK_SECRET') ?? '',
        LINK_BASE_URL: 'https://help.brightline-fiber.example',
      });
    }

    it('passes on a complete setup and never prints a full number', async () => {
      const env = await completeSetup();
      const result = await cli(scratch.root, env, 'doctor');
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /OK {6}Voice agent:/);
      assert.match(result.out, /OK {6}Number routes to the agent: \+1415\*\*\*0199 routes to the agent/);
      assert.match(result.out, /OK {6}Template verification_code: Approved/);
      assert.match(result.out, /OK {6}Template account_link: Approved/);
      assert.match(result.out, /Ready for calls\./);
      assert.ok(!result.out.includes(SUPPORT) && !result.out.includes(VOICE_NUMBER));
    });

    it('fails on a template that is still in review, a number that is unbound and an agent that Sent dials', async () => {
      const env = await completeSetup();
      mock.setTemplateStatus('verification_code', 'PENDING');
      mock.numbers[0]!.agent_id = null;
      mock.agents[0]!.websocket_url = 'wss://agent.example.org/calls';

      const result = await cli(scratch.root, env, 'doctor');
      assert.equal(result.code, 1);
      assert.match(result.out, /FAIL {4}Template verification_code: Sent is still reviewing it[^\n]*\n\s+Fix: Wait for the approval/);
      assert.match(result.out, /FAIL {4}Number routes to the agent: None of the 1 voice number\(s\)[^\n]*\n\s+Fix: Run: npm run cli -- number bind/);
      assert.match(result.out, /FAIL {4}Voice agent:[^\n]*websocket_url[^\n]*\n\s+Fix: Run: npm run cli -- agent update/);

      const fixed = await cli(scratch.root, env, 'agent', 'update');
      assert.equal(fixed.code, 0, fixed.err);
      assert.equal(mock.agents[0]?.websocket_url, null);
    });

    it('warns while a freshly bound number is still moving to the agent', async () => {
      const env = await completeSetup();
      mock.bindsSettle = false;
      const again = await cli(scratch.root, env, 'number', 'bind', VOICE_NUMBER);
      assert.equal(again.code, 0, again.err);
      const result = await cli(scratch.root, env, 'doctor');
      assert.match(result.out, /WARN {4}Number routes to the agent:[^\n]*still moving to the agent \(agent_pending\)/);
      assert.equal(result.code, 0);
    });
  });

  describe('serve mode, where Sent connects to the app', () => {
    const URL_OK = 'wss://calls.example.org/voice/ws';

    beforeEach(async () => {
      mock = await startMock();
      mock.addOwnedNumber(VOICE_NUMBER);
    });

    it('creates an agent with a websocket_url, saves the signing secret to .env without printing it, and says what is next', async () => {
      const created = await cli(scratch.root, cliEnv(mock), 'agent', 'create', '--websocket-url', URL_OK);
      assert.equal(created.code, 0, created.err);
      assert.equal(mock.agents[0]?.websocket_url, URL_OK);
      const secret = envValue(scratch.root, 'SENT_VOICE_SIGNING_SECRET');
      assert.match(secret ?? '', /^whsec_/);
      assert.ok(secret && !created.out.includes(secret) && !created.err.includes(secret), 'the secret is never printed');
      assert.match(created.out, /VOICE_MODE=serve/);
    });

    it('refuses an address that Sent would refuse, and an agent in serve mode without an address', async () => {
      for (const bad of ['ws://calls.example.org/voice/ws', 'wss://127.0.0.1:8080/voice/ws', 'wss://localhost/voice/ws', 'wss://10.0.0.5/voice/ws', 'wss://user:pass@calls.example.org/voice/ws', 'not a url']) {
        const result = await cli(scratch.root, cliEnv(mock), 'agent', 'create', '--websocket-url', bad);
        assert.equal(result.code, 2, bad);
        assert.match(result.err, /websocket address/, bad);
      }
      assert.equal(mock.agents.length, 0);
      const noAddress = await cli(scratch.root, cliEnv(mock, { VOICE_MODE: 'serve' }), 'agent', 'create');
      assert.equal(noAddress.code, 1);
      assert.match(noAddress.err, /--websocket-url wss:\/\/YOUR-HOST\/voice\/ws/);
    });

    it('switches an agent between the two modes with update', async () => {
      const env = cliEnv(mock);
      await cli(scratch.root, env, 'agent', 'create');
      assert.equal(mock.agents[0]?.websocket_url, null);

      const toServe = await cli(scratch.root, env, 'agent', 'update', '--websocket-url', URL_OK);
      assert.equal(toServe.code, 0, toServe.err);
      assert.equal(mock.agents[0]?.websocket_url, URL_OK);
      assert.match(toServe.out, /SENT_VOICE_SIGNING_SECRET is not set/);

      const kept = await cli(scratch.root, cliEnv(mock, { VOICE_MODE: 'serve' }), 'agent', 'update');
      assert.equal(kept.code, 0, kept.err);
      assert.equal(mock.agents[0]?.websocket_url, URL_OK, 'in serve mode a plain update keeps the address');

      const both = await cli(scratch.root, env, 'agent', 'update', '--connect', '--websocket-url', URL_OK);
      assert.equal(both.code, 2);

      const back = await cli(scratch.root, cliEnv(mock, { VOICE_MODE: 'serve' }), 'agent', 'update', '--connect');
      assert.equal(back.code, 0, back.err);
      assert.equal(mock.agents[0]?.websocket_url, null);
      assert.match(back.out, /waits for this app to connect in/);
    });

    async function serveSetup(): Promise<{ env: NodeJS.ProcessEnv; health: Server; healthy: { ok: boolean } }> {
      const setup = cliEnv(mock);
      for (const args of [['agent', 'create', '--websocket-url', URL_OK], ['number', 'bind', VOICE_NUMBER], ['templates'], ['webhook', 'register', 'https://calls.example.org']]) {
        const step = await cli(scratch.root, setup, ...args);
        assert.equal(step.code, 0, `${args.join(' ')}: ${step.err}`);
      }
      mock.setTemplateStatus('verification_code', 'APPROVED');
      mock.setTemplateStatus('account_link', 'APPROVED');
      const healthy = { ok: true };
      const health = createServer((req, res) => {
        res.writeHead(req.url === '/healthz' && healthy.ok ? 200 : 503).end();
      });
      await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
      const env = cliEnv(mock, {
        VOICE_MODE: 'serve',
        SENT_VOICE_AGENT_ID: envValue(scratch.root, 'SENT_VOICE_AGENT_ID') ?? '',
        SENT_VOICE_SIGNING_SECRET: envValue(scratch.root, 'SENT_VOICE_SIGNING_SECRET') ?? '',
        WEBHOOK_SECRET: envValue(scratch.root, 'WEBHOOK_SECRET') ?? '',
        PUBLIC_BASE_URL: `http://127.0.0.1:${(health.address() as AddressInfo).port}`,
      });
      return { env, health, healthy };
    }

    it('passes doctor on a complete serve setup, and warns that the agent address is not the public address of the app', async () => {
      const { env, health } = await serveSetup();
      try {
        const result = await cli(scratch.root, env, 'doctor');
        assert.equal(result.code, 0, result.out);
        assert.match(result.out, /OK {6}Voice agent: The agent .* is a text agent that Sent connects to for each call/);
        assert.match(result.out, /OK {6}Signing secret:/);
        assert.match(result.out, /OK {6}Voice endpoint: 127\.0\.0\.1:\d+ answers GET \/healthz/);
        assert.match(result.out, /WARN {4}Voice address: The agent connects to calls\.example\.org/);
        assert.ok(!result.out.includes(env.SENT_VOICE_SIGNING_SECRET ?? 'x'), 'the secret is never printed');
      } finally {
        health.close();
      }
    });

    it('fails doctor with a fix when the secret is missing, the address does not answer, or the agent has no websocket_url', async () => {
      const { env, health, healthy } = await serveSetup();
      try {
        const noSecret = await cli(scratch.root, { ...env, SENT_VOICE_SIGNING_SECRET: '' }, 'doctor');
        assert.equal(noSecret.code, 1);
        assert.match(noSecret.out, /FAIL {4}Signing secret: [^\n]*\n\s+Fix: Run: npm run cli -- agent rotate-secret/);

        healthy.ok = false;
        const down = await cli(scratch.root, env, 'doctor');
        assert.equal(down.code, 1);
        assert.match(down.out, /FAIL {4}Voice endpoint: GET http:\/\/127\.0\.0\.1:\d+\/healthz answered 503[^\n]*\n\s+Fix: Check that the app is deployed/);

        healthy.ok = true;
        await cli(scratch.root, env, 'agent', 'update', '--connect');
        const noUrl = await cli(scratch.root, env, 'doctor');
        assert.equal(noUrl.code, 1);
        assert.match(noUrl.out, /FAIL {4}Voice agent: [^\n]*it has no websocket_url[^\n]*\n\s+Fix: Run: npm run cli -- agent update --websocket-url wss:\/\/YOUR-HOST\/voice\/ws/);
      } finally {
        health.close();
      }
    });

    it('fails doctor in connect mode for an agent that Sent dials, and in serve mode for a wrong path', async () => {
      const { env, health } = await serveSetup();
      try {
        const connect = await cli(scratch.root, { ...env, VOICE_MODE: 'connect' }, 'doctor');
        assert.equal(connect.code, 1);
        assert.match(connect.out, /FAIL {4}Voice agent: [^\n]*websocket_url[^\n]*\n\s+Fix: Run: npm run cli -- agent update --connect/);

        await cli(scratch.root, env, 'agent', 'update', '--websocket-url', 'wss://calls.example.org/other');
        const wrongPath = await cli(scratch.root, env, 'doctor');
        assert.equal(wrongPath.code, 1);
        assert.match(wrongPath.out, /FAIL {4}Voice agent: [^\n]*ends in \/other, and this app serves \/voice\/ws/);
      } finally {
        health.close();
      }
    });

    it('warns instead of checking the address when PUBLIC_BASE_URL is not set', async () => {
      const { env, health } = await serveSetup();
      try {
        const result = await cli(scratch.root, { ...env, PUBLIC_BASE_URL: '' }, 'doctor');
        assert.match(result.out, /WARN {4}Voice endpoint: PUBLIC_BASE_URL is not set/);
        assert.equal(result.code, 0, result.out);
      } finally {
        health.close();
      }
    });
  });
});
