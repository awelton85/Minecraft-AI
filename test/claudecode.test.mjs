// Tests for the "Claude subscription" provider against a fake `claude` CLI (test/stub). No real CLI calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeProvider, ClaudeCodeError, buildTranscript, resolveSpawn } from '../src/llm/claudecode.js';
import { createProvider, describeLLMError, isRetryableLLMError } from '../src/llm/index.js';

const STUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stub', 'claude');
const tools = [
  { name: 'collect_block', description: 'Collect blocks', params: { type: 'object', properties: { block: { type: 'string' }, count: { type: 'number' } }, required: ['block'] } },
  { name: 'chat', description: 'Say something', params: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
];
const history = [
  { role: 'user', content: 'go get wood' },
  { role: 'assistant', text: 'ok', toolCalls: [{ id: 'call.1', name: 'collect_block', args: { block: 'oak_log' } }], raw: {} },
  { role: 'tool', results: [{ id: 'call.1', name: 'collect_block', content: 'Collected 1', isError: false }, { id: 'c2', name: 'chat', content: 'no one hears', isError: true }] },
  { role: 'user', content: '[status] fine' },
];

function setup(mode = 'ok', reply, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccstub-'));
  const env = { ...process.env, STUB_DIR: dir, STUB_MODE: mode, ANTHROPIC_API_KEY: 'sk-ant-should-not-leak' };
  if (reply !== undefined) env.STUB_REPLY = reply;
  const provider = new ClaudeCodeProvider({ model: 'sonnet', effort: 'low', cliPath: STUB, env, ...extra });
  const call = () => JSON.parse(fs.readFileSync(path.join(dir, 'call.json'), 'utf8'));
  return { provider, call, dir };
}
const argAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('args: print mode, json output, no tools, no MCP, safe mode, replaced system prompt, no secrets', async () => {
  const { provider, call } = setup('ok', 'hello');
  const r = await provider.chat({ system: 'You are Steve.', messages: [{ role: 'user', content: 'hi' }], tools });
  const c = call();
  assert.ok(c.argv.includes('-p'));
  assert.equal(argAfter(c.argv, '--output-format'), 'json');
  assert.equal(argAfter(c.argv, '--tools'), '');
  assert.ok(c.argv.includes('--strict-mcp-config'));
  assert.ok(!c.argv.includes('--mcp-config'));
  assert.ok(c.argv.includes('--safe-mode'));
  assert.ok(c.argv.includes('--disable-slash-commands'));
  assert.ok(c.argv.includes('--no-session-persistence'));
  assert.ok(!c.argv.includes('--append-system-prompt'));
  assert.equal(argAfter(c.argv, '--model'), 'sonnet');
  assert.equal(argAfter(c.argv, '--effort'), 'low');
  assert.ok(c.systemPrompt.startsWith('You are Steve.'));
  assert.ok(c.systemPrompt.includes('collect_block'), 'tools are described in the system prompt');
  assert.equal(c.stdin, 'hi', 'prompt travels on stdin');
  assert.ok(!c.argv.join(' ').includes('hi') || c.argv.every((a) => a !== 'hi'));
  assert.equal(c.hasApiKey, false, 'ANTHROPIC_API_KEY is removed so the plan is billed');
  assert.ok(!JSON.stringify(c.argv).includes('sk-ant'));
  assert.deepEqual(c.cwdEntries, [], 'cwd is an empty directory');
  assert.equal(r.text, 'hello');
  assert.equal(r.raw.provider, 'claude-code');
  assert.equal(r.usage.cost_usd, 0.0123);
  assert.equal(r.usage.output_tokens, 5);
});

test('transcript serialisation of a multi-turn history with tool calls and results', () => {
  const t = buildTranscript(history);
  assert.match(t, /\[user\]\ngo get wood/);
  assert.match(t, /\[assistant\]\nok\n```json\n\{"tool_calls":\[\{"name":"collect_block","args":\{"block":"oak_log"\}\}\]\}\n```/);
  assert.match(t, /\[tool results\]\n- collect_block: Collected 1\n- chat: FAILED: no one hears/);
  assert.match(t, /\[user\]\n\[status\] fine/);
  assert.match(t, /Write the next assistant turn now/);
  assert.equal(buildTranscript([{ role: 'user', content: 'just this' }]), 'just this');
});

test('multi-turn history reaches the CLI on stdin', async () => {
  const { provider, call } = setup('ok', 'fine');
  await provider.chat({ system: 's', messages: history, tools });
  assert.equal(call().stdin, buildTranscript(history));
});

test('tool calls are parsed from a fenced json block; unknown tools are ignored', async () => {
  const reply = 'Getting wood.\n```json\n{"tool_calls":[{"name":"collect_block","args":{"block":"oak_log","count":3}},{"name":"rm_rf","args":{}}]}\n```';
  const { provider } = setup('ok', reply);
  const r = await provider.chat({ system: 's', messages: history, tools });
  assert.equal(r.toolCalls.length, 1);
  assert.deepEqual(r.toolCalls[0].args, { block: 'oak_log', count: 3 });
  assert.ok(r.toolCalls[0].id);
  assert.equal(r.text, 'Getting wood.');
  assert.equal(r.stopReason, 'tool_use');
});

test('toolChoice none: no tool instructions and no parsing (used for summaries)', async () => {
  const { provider, call } = setup('ok', '```json\n{"tool_calls":[{"name":"chat","args":{"text":"x"}}]}\n```');
  const r = await provider.chat({ system: 'Summarise.', messages: [{ role: 'user', content: 'x' }], tools, toolChoice: 'none' });
  assert.ok(!call().systemPrompt.includes('collect_block'));
  assert.equal(r.toolCalls.length, 0);
});

test('accepts an array-shaped JSON output', async () => {
  const { provider } = setup('array', 'from array');
  assert.equal((await provider.chat({ system: 's', messages: history, tools })).text, 'from array');
});

test('test() returns a connection message', async () => {
  const { provider, call } = setup('ok', 'OK');
  const msg = await provider.test();
  assert.match(msg, /^Connected to Claude Code \(sonnet/);
  assert.equal(call().stdin, 'Reply with just OK.');
});

const errCases = [
  ['login', 'not-logged-in', /not signed in: run `claude` once in a terminal/, false],
  ['usage', 'usage-limit', /Claude plan usage limit reached/, true],
  ['rate', 'rate-limit', /rate limiting/, true],
  ['toolong', 'context', /too long/, true],
  ['exit1', 'cli-error', /something exploded/, true],
  ['garbage', 'cli-error', /not json at all/, true],
];
for (const [mode, kind, re, retry] of errCases) {
  test(`error mapping: ${mode}`, async () => {
    const { provider } = setup(mode);
    await assert.rejects(provider.chat({ system: 's', messages: history, tools }), (e) => {
      assert.ok(e instanceof ClaudeCodeError);
      assert.equal(e.kind, kind);
      assert.match(describeLLMError(e), re);
      assert.equal(isRetryableLLMError(provider, e), retry);
      return true;
    });
  });
}

test('error mapping: CLI not installed is fatal with an install hint', async () => {
  const { provider } = setup('ok', 'x', { cliPath: '/nonexistent/claude' });
  await assert.rejects(provider.chat({ system: 's', messages: history, tools }), (e) => {
    assert.equal(e.kind, 'not-installed');
    assert.match(describeLLMError(e), /not found at "\/nonexistent\/claude": install it from https:\/\/claude\.com\/claude-code/);
    assert.equal(isRetryableLLMError(provider, e), false);
    return true;
  });
});

test('abort signal kills the child process', async () => {
  const { provider, call } = setup('slow');
  const ac = new AbortController();
  const p = provider.chat({ system: 's', messages: history, tools, signal: ac.signal });
  await waitFor(() => tryCall(call));
  const pid = call().pid;
  ac.abort();
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.equal(isRetryableLLMError(provider, { name: 'AbortError' }), false);
  await waitFor(() => !alive(pid));
  assert.ok(!alive(pid), 'child is dead');
});

test('timeout kills the child process and is retryable', async () => {
  const { provider, call } = setup('slow', undefined, { timeoutSeconds: 10 });
  provider.timeoutMs = 800; // below the validated minimum, tests only
  const t0 = Date.now();
  await assert.rejects(provider.chat({ system: 's', messages: history, tools }), (e) => {
    assert.equal(e.kind, 'timeout');
    assert.equal(isRetryableLLMError(provider, e), true);
    return true;
  });
  assert.ok(Date.now() - t0 < 5000);
  const pid = call().pid;
  await waitFor(() => !alive(pid));
  assert.ok(!alive(pid));
});

test('already-aborted signal does not start a process', async () => {
  const { provider, dir } = setup('ok');
  const ac = new AbortController(); ac.abort();
  await assert.rejects(provider.chat({ system: 's', messages: history, tools, signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.ok(!fs.existsSync(path.join(dir, 'call.json')));
});

test('Windows spawning: exe direct, cmd via quoted shell, no prompt on the command line', () => {
  const args = ['-p', '--system-prompt-file', 'C:\\Users\\A B\\t\\system.txt', '--tools', '', '--model', 'sonnet'];
  const exe = resolveSpawn('C:\\Tools\\claude.exe', args, 'win32', {});
  assert.deepEqual([exe.shell, exe.command, exe.args], [false, 'C:\\Tools\\claude.exe', args]);
  const cmd = resolveSpawn('C:\\Users\\A B\\npm\\claude.cmd', args, 'win32', {});
  assert.equal(cmd.shell, true);
  assert.equal(cmd.command, '"C:\\Users\\A B\\npm\\claude.cmd" -p --system-prompt-file "C:\\Users\\A B\\t\\system.txt" --tools "" --model sonnet');
  assert.equal(resolveSpawn('claude', args, 'linux').shell, false);
  // bare "claude" with nothing on PATH falls back to npm's claude.cmd shim
  assert.match(resolveSpawn('claude', args, 'win32', { PATH: 'C:\\nowhere' }).command, /^claude\.cmd /);
});

test('createProvider wires settings; validates model/effort characters', () => {
  const settings = { llm: { claudeCode: { model: 'opus', effort: 'high', cliPath: STUB, timeoutSeconds: 30 } } };
  const p = createProvider('claude-code', settings, {});
  assert.equal(p.name, 'claude-code');
  assert.equal(p.model, 'opus');
  assert.equal(p.effort, 'high');
  assert.equal(p.timeoutMs, 30_000);
  assert.equal(createProvider('claude-code', settings, {}, { model: 'haiku' }).model, 'haiku');
  assert.throws(() => createProvider('claude-code', { llm: { claudeCode: { model: 'x; rm -rf /' } } }, {}));
});

test('Agent-style loop: scripted CLI reply -> tool call -> result fed back', async () => {
  const { provider, call } = setup('ok', 'On it.\n```json\n{"tool_calls":[{"name":"chat","args":{"text":"hi"}}]}\n```');
  const hist = [{ role: 'user', content: 'say hi' }];
  const reply = await provider.chat({ system: 'Steve', messages: hist, tools });
  hist.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, raw: reply.raw });
  hist.push({ role: 'tool', results: [{ id: reply.toolCalls[0].id, name: 'chat', content: 'sent', isError: false }] });
  await provider.chat({ system: 'Steve', messages: hist, tools });
  assert.match(call().stdin, /\[assistant\]\nOn it\.\n```json\n\{"tool_calls":\[\{"name":"chat","args":\{"text":"hi"\}\}\]\}/);
  assert.match(call().stdin, /\[tool results\]\n- chat: sent/);
});

function tryCall(call) { try { call(); return true; } catch { return false; } }
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function waitFor(fn, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); }
}
