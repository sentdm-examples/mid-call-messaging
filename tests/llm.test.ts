import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AnthropicChat, createLlm, LLMError, type LlmOptions, type Message, mergeMessages, OpenAIChat, type ToolSpec } from '../src/llm';

const KEY = 'sk-test-secret-key-0000';
const TOOLS: ToolSpec[] = [{ name: 'send_link', description: 'Texts a link.', parameters: { type: 'object', properties: { kind: { type: 'string' } } } }];
const user = (text: string): Message => ({ role: 'user', text, toolCalls: [], toolResults: [] });

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = Response | Error | ((signal: AbortSignal) => Promise<Response>);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function fakeFetch(replies: Reply[]) {
  const seen: Seen[] = [];
  const impl: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const next = replies.shift();
    if (next === undefined) throw new Error('no more replies');
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(init?.signal as AbortSignal);
    return next;
  };
  return { impl, seen };
}

function options(replies: Reply[], extra: Partial<LlmOptions> = {}) {
  const fake = fakeFetch(replies);
  const sleeps: number[] = [];
  const base: LlmOptions = {
    provider: 'anthropic',
    apiKey: KEY,
    model: 'test-model',
    baseUrl: null,
    timeoutMs: 10_000,
    fetch: fake.impl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...extra,
  };
  return { ...fake, sleeps, base };
}

const failsWith = async (work: Promise<unknown>, kind: string) => {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof LLMError, String(error));
    assert.equal(error.kind, kind);
    assert.ok(!error.message.includes(KEY), 'the key is not in the message');
    return true;
  });
};

describe('Anthropic messages', () => {
  test('sends the key in a header, the tools as input schemas, and reads text and tool use', async () => {
    const { base, seen } = options([json({ content: [{ type: 'text', text: ' Sure. ' }, { type: 'tool_use', id: 'tu_1', name: 'send_link', input: { kind: 'bill' } }] })]);
    const completion = await new AnthropicChat(base).complete('system prompt', [user('hi')], TOOLS);
    assert.equal(completion.text, 'Sure.');
    assert.deepEqual(completion.toolCalls, [{ id: 'tu_1', name: 'send_link', arguments: { kind: 'bill' }, error: null }]);
    assert.equal(seen[0]?.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(seen[0]?.headers['x-api-key'], KEY);
    assert.equal(seen[0]?.headers['anthropic-version'], '2023-06-01');
    assert.equal(seen[0]?.body.system, 'system prompt');
    assert.deepEqual(seen[0]?.body.tools, [{ name: 'send_link', description: 'Texts a link.', input_schema: TOOLS[0]?.parameters }]);
  });

  test('maps tool calls and results into content blocks, results first, and merges neighbours of one role', async () => {
    const { base, seen } = options([json({ content: [{ type: 'text', text: 'ok' }] })]);
    const history: Message[] = [
      user('The call has connected.'),
      { role: 'assistant', text: 'Checking.', toolCalls: [{ id: 'tu_1', name: 'send_link', arguments: { kind: 'bill' }, error: null }], toolResults: [] },
      { role: 'user', text: '', toolCalls: [], toolResults: [{ callId: 'tu_1', content: 'Refused.', isError: true }] },
      user('Code check: the code was correct.'),
    ];
    await new AnthropicChat(base).complete('s', history, TOOLS);
    assert.deepEqual(seen[0]?.body.messages, [
      { role: 'user', content: 'The call has connected.' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'tu_1', name: 'send_link', input: { kind: 'bill' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'Refused.', is_error: true }, { type: 'text', text: 'Code check: the code was correct.' }] },
    ]);
  });

  test('uses a custom base URL without a trailing slash problem', async () => {
    const { base, seen } = options([json({ content: [] })], { baseUrl: 'https://proxy.example/' });
    await new AnthropicChat(base).complete('s', [user('hi')], []);
    assert.equal(seen[0]?.url, 'https://proxy.example/v1/messages');
    assert.equal('tools' in (seen[0]?.body ?? {}), false);
  });

  test('an answer with no content array is an invalid response', async () => {
    await failsWith(new AnthropicChat(options([json({ id: 'x' })]).base).complete('s', [user('hi')], []), 'invalid_response');
  });
});

describe('OpenAI compatible chat', () => {
  test('sends a bearer token, tools as functions, and reads tool calls with JSON arguments', async () => {
    const { base, seen } = options([json({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_link', arguments: '{"kind":"outage_status"}' } }] } }] })], { provider: 'openai', baseUrl: 'https://llm.example/v1' });
    const completion = await createLlm(base).complete('sys', [user('hi')], TOOLS);
    assert.equal(completion.text, '');
    assert.deepEqual(completion.toolCalls, [{ id: 'c1', name: 'send_link', arguments: { kind: 'outage_status' }, error: null }]);
    assert.equal(seen[0]?.url, 'https://llm.example/v1/chat/completions');
    assert.equal(seen[0]?.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(list(seen[0]?.body.messages)[0], { role: 'system', content: 'sys' });
    assert.deepEqual(list(seen[0]?.body.tools)[0], { type: 'function', function: { name: 'send_link', description: 'Texts a link.', parameters: TOOLS[0]?.parameters } });
  });

  test('turns tool results into tool messages and keeps assistant tool calls', async () => {
    const { base, seen } = options([json({ choices: [{ message: { content: 'Done.' } }] })], { provider: 'openai' });
    await new OpenAIChat(base).complete(
      's',
      [
        user('hi'),
        { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'send_link', arguments: { kind: 'bill' }, error: null }], toolResults: [] },
        { role: 'user', text: '', toolCalls: [], toolResults: [{ callId: 'c1', content: 'Sent.', isError: false }] },
      ],
      TOOLS,
    );
    assert.deepEqual(list(seen[0]?.body.messages).slice(2), [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_link', arguments: '{"kind":"bill"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'Sent.' },
    ]);
  });

  test('arguments that are not valid JSON become an error on the call, not a crash', async () => {
    const { base } = options([json({ choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'send_link', arguments: '{"kind":' } }, { id: 'c2', function: { name: 'end_call', arguments: '[1]' } }] } }] })], { provider: 'openai' });
    const completion = await new OpenAIChat(base).complete('s', [user('hi')], TOOLS);
    assert.match(completion.toolCalls[0]?.error ?? '', /not valid JSON/);
    assert.match(completion.toolCalls[1]?.error ?? '', /not an object/);
  });

  test('an answer with no choices is an invalid response', async () => {
    await failsWith(new OpenAIChat(options([json({ choices: [] })], { provider: 'openai' }).base).complete('s', [user('hi')], []), 'invalid_response');
  });
});

describe('errors', () => {
  test('a refused key is auth and is not retried', async () => {
    const { base, seen } = options([json({ error: { message: 'bad key' } }, 401)]);
    await failsWith(new AnthropicChat(base).complete('s', [user('hi')], []), 'auth');
    assert.equal(seen.length, 1);
  });

  test('a rejected request is bad_request and is not retried, and the error does not echo the request', async () => {
    const { base, seen } = options([json({ error: { type: 'invalid_request_error', message: 'the caller said 482915' } }, 400)]);
    await assert.rejects(new AnthropicChat(base).complete('s', [user('hi')], []), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.equal(error.kind, 'bad_request');
      assert.ok(!error.message.includes('482915'));
      return true;
    });
    assert.equal(seen.length, 1);
  });

  test('a server error is retried with jitter and then succeeds', async () => {
    const { base, seen, sleeps } = options([json({}, 503), json({}, 529), json({ content: [{ type: 'text', text: 'Hello.' }] })], { random: () => 0.5 });
    const completion = await new AnthropicChat(base).complete('s', [user('hi')], []);
    assert.equal(completion.text, 'Hello.');
    assert.equal(seen.length, 3);
    assert.deepEqual(sleeps, [250, 500]);
  });

  test('retries stop after the configured number, with the kind of the last failure', async () => {
    const { base, seen } = options([json({}, 500), json({}, 500), json({}, 500), json({}, 500)], { maxRetries: 2 });
    await failsWith(new AnthropicChat(base).complete('s', [user('hi')], []), 'server');
    assert.equal(seen.length, 3);
  });

  test('a rate limit honors Retry-After up to a cap', async () => {
    const { base, sleeps } = options([json({}, 429, { 'retry-after': '1' }), json({}, 429, { 'retry-after': '120' }), json({}, 429)]);
    await failsWith(new AnthropicChat(base).complete('s', [user('hi')], []), 'rate_limit');
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  test('a dropped connection is retried and then reported as connection', async () => {
    const { base, seen } = options([new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed')]);
    await failsWith(new AnthropicChat(base).complete('s', [user('hi')], []), 'connection');
    assert.equal(seen.length, 3);
  });

  test('a request that outlasts the time budget is a timeout', async () => {
    const hang = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const { base } = options([hang], { timeoutMs: 30 });
    await failsWith(new AnthropicChat(base).complete('s', [user('hi')], []), 'timeout');
  });

  test('the caller can cancel a request, which is not a timeout', async () => {
    const hang = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const { base } = options([hang]);
    const controller = new AbortController();
    const pending = new AnthropicChat(base).complete('s', [user('hi')], [], controller.signal);
    controller.abort();
    await failsWith(pending, 'connection');
  });

  test('an answer that is not JSON, or not an object, is invalid', async () => {
    await failsWith(new AnthropicChat(options([new Response('<html>oops</html>', { status: 200 })]).base).complete('s', [user('hi')], []), 'invalid_response');
    await failsWith(new AnthropicChat(options([json([1, 2])]).base).complete('s', [user('hi')], []), 'invalid_response');
  });

  test('an oversized answer is refused by its declared length and by its streamed length', async () => {
    const declared = new Response('{}', { status: 200, headers: { 'content-length': '999999' } });
    await failsWith(new AnthropicChat(options([declared], { maxResponseBytes: 1000 }).base).complete('s', [user('hi')], []), 'invalid_response');
    const streamed = new Response(JSON.stringify({ content: [{ type: 'text', text: 'x'.repeat(5000) }] }), { status: 200 });
    await failsWith(new AnthropicChat(options([streamed], { maxResponseBytes: 1000 }).base).complete('s', [user('hi')], []), 'invalid_response');
  });
});

describe('mergeMessages', () => {
  test('joins neighbours of one role and keeps tool results together', () => {
    const merged = mergeMessages([user('a'), user('b'), { role: 'assistant', text: 'x', toolCalls: [], toolResults: [] }, { role: 'assistant', text: 'y', toolCalls: [], toolResults: [] }]);
    assert.deepEqual(merged.map((message) => [message.role, message.text]), [['user', 'a\nb'], ['assistant', 'x y']]);
  });
});

describe('tool calls and their results', () => {
  const call = (id: string) => ({ id, name: 'send_link', arguments: { kind: 'bill' }, error: null });
  const calling = (...ids: string[]): Message => ({ role: 'assistant', text: '', toolCalls: ids.map(call), toolResults: [] });
  const results = (...ids: string[]): Message => ({ role: 'user', text: '', toolCalls: [], toolResults: ids.map((callId) => ({ callId, content: `Result ${callId}.`, isError: false })) });

  test('OpenAI gets the assistant tool calls, then one tool message per call, then the caller words', async () => {
    const { base, seen } = options([json({ choices: [{ message: { content: 'Ok.' } }] })], { provider: 'openai' });
    await new OpenAIChat(base).complete('s', [user('hi'), calling('a', 'b'), results('b', 'a'), user('and another thing')], TOOLS);
    const wire = list(seen[0]?.body.messages).slice(2);
    assert.deepEqual(
      wire.map((entry) => (entry as { role: string }).role),
      ['assistant', 'tool', 'tool', 'user'],
    );
    assert.deepEqual(wire.slice(1, 3), [
      { role: 'tool', tool_call_id: 'a', content: 'Result a.' },
      { role: 'tool', tool_call_id: 'b', content: 'Result b.' },
    ]);
  });

  test('a tool call whose result was lost gets an error result, so the provider does not refuse the history', async () => {
    const openai = options([json({ choices: [{ message: { content: 'Ok.' } }] })], { provider: 'openai' });
    await new OpenAIChat(openai.base).complete('s', [user('hi'), calling('a'), user('hello?')], TOOLS);
    const wire = list(openai.seen[0]?.body.messages).slice(2);
    assert.equal(JSON.stringify(wire[1]).includes('"tool_call_id":"a"'), true);
    assert.equal(JSON.stringify(wire[1]).includes('No result was recorded'), true);
    assert.equal((wire[2] as { role: string }).role, 'user');

    const anthropic = options([json({ content: [] })]);
    await new AnthropicChat(anthropic.base).complete('s', [user('hi'), calling('a'), user('hello?')], TOOLS);
    const second = list(anthropic.seen[0]?.body.messages)[2] as { content: { type: string; tool_use_id?: string; is_error?: boolean }[] };
    assert.deepEqual(second.content.slice(0, 1).map((block) => [block.type, block.tool_use_id, block.is_error]), [['tool_result', 'a', true]]);
  });

  test('a history that ends on tool calls gets a closing results message, and a stray result is dropped', () => {
    const ended = mergeMessages([user('hi'), calling('a')]);
    assert.deepEqual(ended.map((message) => message.role), ['user', 'assistant', 'user']);
    assert.equal(ended[2]?.toolResults[0]?.callId, 'a');
    const stray = mergeMessages([user('hi'), results('x'), user('more')]);
    assert.equal(stray.length, 1);
    assert.deepEqual(stray[0]?.toolResults, []);
  });

  test('a history that is already in order is left as it is', () => {
    const history = [user('hi'), calling('a'), results('a'), { role: 'assistant' as const, text: 'Done.', toolCalls: [], toolResults: [] }];
    assert.deepEqual(mergeMessages(history), history);
  });
});
