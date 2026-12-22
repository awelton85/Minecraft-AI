// OpenRouter provider against a local fake of its API (no network, no key, no spend).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { OpenRouterProvider } from '../src/llm/openrouter.js';
import { createProvider, describeLLMError, isRetryableLLMError, PROVIDERS } from '../src/llm/index.js';

const MODELS = [
  { id: 'qwen/qwen3-235b-a22b', context_length: 40960, supported_parameters: ['tools', 'temperature'] },
  { id: 'meta/no-tools-model', context_length: 8192, supported_parameters: ['temperature'] },
  { id: 'anthropic/claude-sonnet', context_length: 1_000_000, supported_parameters: ['tools'] },
  { id: 'openai/text-embedding-3', context_length: 8192, supported_parameters: ['tools'] },
];

async function fakeOpenRouter(handler) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const r = { method: req.method, url: req.url, auth: req.headers.authorization, headers: req.headers, body: body ? JSON.parse(body) : null };
    seen.push(r);
    const out = handler(r) ?? { status: 404, json: { error: { message: 'not found' } } };
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.json));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/api/v1`, seen, close: () => new Promise((r) => srv.close(r)) };
}

const okHandler = (keyInfo) => (r) => {
  if (r.url.endsWith('/models')) return { json: { data: MODELS } };
  if (r.url.endsWith('/key')) return { json: { data: keyInfo } };
  if (r.url.endsWith('/chat/completions')) {
    const calls = r.body.tools ? [{ id: 'c1', type: 'function', function: { name: 'collect_block', arguments: '{"block":"oak_log","count":2}' } }] : undefined;
    return { json: { choices: [{ message: { role: 'assistant', content: r.body.tools ? 'Getting wood.' : 'OK', tool_calls: calls }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } } };
  }
};

beforeEachReset();
function beforeEachReset() { test.beforeEach(() => { OpenRouterProvider.cache = { data: null, at: 0, url: '' }; }); }

test('openrouter is a registered provider and reads its own key and settings', () => {
  assert.ok(PROVIDERS.includes('openrouter'));
  const sm = { getSecret: (k) => (k === 'openrouterApiKey' ? 'sk-or-test' : 'WRONG') };
  const p = createProvider('openrouter', { llm: { openrouter: { model: 'qwen/qwen3-235b-a22b', toolMode: 'json', temperature: 0.2 } } }, sm);
  assert.equal(p.name, 'openrouter');
  assert.equal(p.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(p.configuredModel, 'qwen/qwen3-235b-a22b');
  assert.equal(p.toolMode, 'json');
  assert.equal(p.hasKey, true);
  // per-character model override
  assert.equal(createProvider('openrouter', { llm: { openrouter: { model: 'a/b' } } }, sm, { model: 'c/d' }).configuredModel, 'c/d');
});

test('lists only tool-capable chat models, sorted, with the key sent as a bearer token and no identifying headers', async () => {
  const f = await fakeOpenRouter(okHandler({}));
  try {
    const p = new OpenRouterProvider({ apiKey: 'sk-or-test', baseUrl: f.url });
    assert.deepEqual(await p.listModels(), ['anthropic/claude-sonnet', 'qwen/qwen3-235b-a22b']);
    assert.equal(f.seen[0].auth, 'Bearer sk-or-test');
    assert.equal(f.seen[0].headers['http-referer'], undefined);
    assert.equal(f.seen[0].headers['x-title'], undefined);
  } finally { await f.close(); }
});

test('chat: native tool calls come back in the internal format, tagged openrouter', async () => {
  const f = await fakeOpenRouter(okHandler({}));
  try {
    const p = new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url });
    const tools = [{ name: 'collect_block', description: 'collect', params: { type: 'object', properties: { block: { type: 'string' }, count: { type: 'number' } } } }];
    const out = await p.chat({ system: 'sys', messages: [{ role: 'user', content: 'get wood' }], tools });
    assert.equal(out.raw.provider, 'openrouter');
    assert.equal(out.raw.model, 'qwen/qwen3-235b-a22b');
    assert.deepEqual(out.toolCalls.map((c) => [c.name, c.args]), [['collect_block', { block: 'oak_log', count: 2 }]]);
    const req = f.seen.find((r) => r.url.endsWith('/chat/completions'));
    assert.equal(req.body.model, 'qwen/qwen3-235b-a22b');
    assert.equal(req.body.tools[0].function.name, 'collect_block');
  } finally { await f.close(); }
});

test('context size comes from the model list when contextTokens is 0, and from settings otherwise', async () => {
  const f = await fakeOpenRouter(okHandler({}));
  try {
    const auto = new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url, contextTokens: 0 });
    await auto.resolveModel();
    assert.equal(auto.maxContextChars, Math.floor(40960 * 0.7 * 3.2));
    const big = new OpenRouterProvider({ apiKey: 'k', model: 'anthropic/claude-sonnet', baseUrl: f.url });
    await big.resolveModel();
    assert.equal(big.maxContextChars, Math.floor(200_000 * 0.7 * 3.2), 'capped so a 1M-token model does not resend huge histories');
    const fixed = new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url, contextTokens: 16384 });
    await fixed.resolveModel();
    assert.equal(fixed.maxContextChars, Math.floor(16384 * 0.7 * 3.2));
  } finally { await f.close(); }
});

test('missing key or model fails fast with a clear, non-retryable error', async () => {
  const noKey = new OpenRouterProvider({ model: 'a/b' });
  await assert.rejects(noKey.chat({ system: '', messages: [{ role: 'user', content: 'x' }], tools: [] }), (e) => {
    assert.match(describeLLMError(e), /No OpenRouter API key/);
    assert.equal(isRetryableLLMError(noKey, e), false);
    return true;
  });
  const noModel = new OpenRouterProvider({ apiKey: 'k' });
  await assert.rejects(noModel.test(), (e) => /No OpenRouter model chosen/.test(describeLLMError(e)));
});

test('HTTP errors get OpenRouter-specific messages and retry rules', async () => {
  for (const [status, re, retry] of [[401, /rejected the API key/, false], [402, /out of credits/, false], [404, /model not found/, false], [429, /rate limit/, true], [503, /down or overloaded/, true]]) {
    const f = await fakeOpenRouter((r) => (r.url.endsWith('/chat/completions') ? { status, json: { error: { message: `status ${status}`, code: status } } } : okHandler({})(r)));
    try {
      const p = new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url });
      p.client.maxRetries = 0;
      await assert.rejects(p.chat({ system: '', messages: [{ role: 'user', content: 'x' }], tools: [] }), (e) => {
        assert.match(describeLLMError(e), re, `status ${status}`);
        assert.doesNotMatch(describeLLMError(e), /LM Studio/);
        assert.equal(isRetryableLLMError(p, e), retry, `retry ${status}`);
        return true;
      });
    } finally { await f.close(); }
  }
});

test('test connection reports spend, and warns when the key has no credit limit', async () => {
  let f = await fakeOpenRouter(okHandler({ usage: 1.234, limit: 10, limit_remaining: 8.766 }));
  try {
    const msg = await new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url }).test();
    assert.match(msg, /Connected to OpenRouter model qwen\/qwen3-235b-a22b/);
    assert.match(msg, /Spent \$1\.23 of the key's \$10\.00 limit, \$8\.77 left/);
  } finally { await f.close(); }
  f = await fakeOpenRouter(okHandler({ usage: 0.5, limit: null }));
  try {
    const msg = await new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b', baseUrl: f.url }).test();
    assert.match(msg, /no credit limit/);
  } finally { await f.close(); }
});
