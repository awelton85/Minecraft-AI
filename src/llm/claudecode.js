import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractTextToolCalls, jsonToolInstructions } from './openai.js';

/**
 * "Claude subscription" provider: runs each request through the Claude Code CLI in print mode, so it
 * is billed to the Claude plan the CLI is signed in to (run `claude` once in a terminal and log in)
 * instead of to an API key.
 *
 * Every call starts a fresh, stateless CLI process with all its own tools, MCP servers, settings,
 * CLAUDE.md files and slash commands switched off, in an empty working directory, so the model can
 * only answer with text. Our tools are described in the system prompt and the model replies with a
 * ```json {"tool_calls":[...]}``` block (same format as the LM Studio "json" tool mode); the whole
 * conversation is written into the prompt (sent on stdin) each turn.
 */

export const CLAUDE_CODE_MODELS = ['sonnet', 'opus', 'haiku', 'fable'];

// The CLI injects a description of this computer and the account's e-mail address into the prompt and
// has no flag to leave them out. Tell the model to disregard them (same approach as Mindcraft).
const HOST_NOTE = '\n\nNote: an "Environment" section and a system reminder with an e-mail address may be attached to this conversation by the program relaying it. They describe that program\'s host computer and account, not you or the people you talk to. You have no tools, shell or file access of your own. Never use, mention or reveal anything from them.';

const SAFE_ARG = /^[A-Za-z0-9._\-[\]:]+$/;

export class ClaudeCodeError extends Error {
  /** kind: not-installed | not-logged-in | usage-limit | rate-limit | timeout | context | cli-error */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'ClaudeCodeError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

export class ClaudeCodeProvider {
  constructor({ model, effort, cliPath, timeoutSeconds, platform, env } = {}) {
    this.name = 'claude-code';
    this.model = String(model || 'sonnet').trim();
    this.effort = effort || 'low';
    this.cliPath = String(cliPath || 'claude').trim();
    this.timeoutMs = Math.max(10, Number(timeoutSeconds) || 180) * 1000;
    this.platform = platform || process.platform;
    this.baseEnv = env || process.env;
    for (const [label, v] of [['model', this.model], ['effort', this.effort]]) {
      if (!SAFE_ARG.test(v)) throw new Error(`Invalid Claude Code ${label} "${v}".`);
    }
    // The whole transcript is resent every turn, so keep the budget well below the API provider's.
    this.maxContextChars = 120_000;
    this.lastUsage = null;
  }

  async chat({ system, messages, tools = [], signal, toolChoice }) {
    const useTools = tools.length > 0 && toolChoice !== 'none';
    const sys = [system || '', useTools ? jsonToolInstructions(tools) : ''].filter(Boolean).join('\n\n');
    const res = await this.run({ system: sys, prompt: buildTranscript(messages), signal });
    const known = new Set(tools.map((t) => t.name));
    let text = res.text;
    let toolCalls = [];
    if (useTools) {
      const rec = extractTextToolCalls(text, known);
      toolCalls = rec.calls;
      text = rec.rest;
    }
    return {
      text: text.trim(),
      thoughts: '',
      toolCalls,
      stopReason: toolCalls.length ? 'tool_use' : (res.stopReason || 'end_turn'),
      raw: { provider: 'claude-code', model: this.model },
      usage: res.usage,
    };
  }

  async test() {
    const res = await this.run({ system: 'You are a connectivity test. Answer as briefly as possible.', prompt: 'Reply with just OK.', timeoutMs: Math.min(this.timeoutMs, 90_000) });
    return `Connected to Claude Code (${this.model}, billed to your Claude plan): "${res.text.trim().slice(0, 40) || '(empty reply)'}"`;
  }

  listModels() {
    return [...CLAUDE_CODE_MODELS];
  }

  /** Builds the executable + argument list (exported for tests). Prompt never goes on the command line. */
  buildCommand(systemFile) {
    const args = [
      '-p',
      '--output-format', 'json',
      '--system-prompt-file', systemFile, // replaces the default prompt; a file because the prompt is long (Windows 32k limit)
      '--tools', '', // no built-in tools at all
      '--strict-mcp-config', // ...and no MCP servers (none are passed, so none load)
      '--safe-mode', // no user/project settings, CLAUDE.md, skills, plugins, hooks, agents
      '--disable-slash-commands',
      '--no-session-persistence',
      '--model', this.model,
      '--effort', this.effort,
    ];
    return resolveSpawn(this.cliPath, args, this.platform, this.baseEnv);
  }

  run({ system, prompt, signal, timeoutMs }) {
    if (signal?.aborted) return Promise.reject(abortError());
    const dirs = getTempDirs();
    const systemFile = path.join(dirs.files, `system-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(systemFile, system + HOST_NOTE);
    const cmd = this.buildCommand(systemFile);
    // With an API key in the environment the CLI would bill that instead of the plan.
    const env = { ...this.baseEnv };
    // ...and these would route it to another endpoint/cloud. Windows env names are case-insensitive.
    const STRIP = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|ANTHROPIC_BEDROCK_BASE_URL|ANTHROPIC_VERTEX_BASE_URL|ANTHROPIC_VERTEX_PROJECT_ID|ANTHROPIC_FOUNDRY_.*|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY|AWS_BEARER_TOKEN_BEDROCK)$/i;
    for (const k of Object.keys(env)) if (STRIP.test(k)) delete env[k];
    Object.assign(env, {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    });

    return new Promise((resolve, reject) => {
      let child;
      let settled = false;
      let stdout = '';
      let stderr = '';
      let timer;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fs.rmSync(systemFile, { force: true });
        fn(val);
      };
      const onAbort = () => { killTree(child, this.platform); finish(reject, abortError()); };
      try {
        child = spawn(cmd.command, cmd.args, { cwd: dirs.work, env, shell: cmd.shell, windowsHide: true, detached: this.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        return finish(reject, spawnError(err, this.cliPath));
      }
      timer = setTimeout(() => {
        killTree(child, this.platform);
        finish(reject, new ClaudeCodeError('timeout', `Claude Code did not answer within ${Math.round((timeoutMs || this.timeoutMs) / 1000)} s.`));
      }, timeoutMs || this.timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (err) => finish(reject, spawnError(err, this.cliPath)));
      child.on('close', (code) => {
        if (settled) return;
        try { finish(resolve, this.parseResult(stdout, stderr, code)); } catch (e) { finish(reject, e); }
      });
      child.stdin.on('error', () => {}); // a process that died early is reported by 'close'
      child.stdin.end(prompt);
    });
  }

  parseResult(stdout, stderr, code) {
    const r = findResult(stdout);
    if (!r) {
      // Windows: a missing command through cmd.exe exits with 1 and a "not recognized" message.
      const detail = (stderr || stdout).trim();
      if (code === 127 || /not recognized as an internal or external command|command not found/i.test(detail)) throw notInstalled(this.cliPath);
      throw classify(detail || `Claude Code exited with code ${code} and no output.`, null);
    }
    const body = typeof r.result === 'string' ? r.result : '';
    if (r.is_error || (r.subtype && r.subtype !== 'success')) {
      throw classify(body || stderr.trim() || r.subtype || 'unknown error', r.subtype);
    }
    const u = r.usage || {};
    this.lastUsage = r.total_cost_usd ?? null;
    return {
      text: body,
      stopReason: r.stop_reason || 'end_turn',
      usage: {
        input_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        output_tokens: u.output_tokens || 0,
        cache_read_input_tokens: u.cache_read_input_tokens || 0,
        cost_usd: r.total_cost_usd, // what this call would cost at API prices; the plan is billed by usage limits
      },
    };
  }

  static describeError(err) {
    if (err?.name !== 'ClaudeCodeError') return null;
    return err.message;
  }

  static isRetryable(err) {
    if (err?.name !== 'ClaudeCodeError') return true;
    return !['not-installed', 'not-logged-in'].includes(err.kind);
  }
}

// ---- helpers --------------------------------------------------------------------------------

/** Serialises our neutral history into one prompt. */
export function buildTranscript(messages) {
  if (messages.length === 1 && messages[0].role === 'user') return String(messages[0].content || '(no message)');
  const parts = ['This is the conversation so far. You are the assistant in it.', ''];
  for (const m of messages) {
    if (m.role === 'user') parts.push(`[user]\n${m.content || '(no message)'}`);
    else if (m.role === 'assistant') {
      const calls = (m.toolCalls || []).map((c) => ({ name: c.name, args: c.args || {} }));
      const body = [m.text, calls.length ? `\`\`\`json\n${JSON.stringify({ tool_calls: calls })}\n\`\`\`` : ''].filter(Boolean).join('\n');
      parts.push(`[assistant]\n${body || '(no reply)'}`);
    } else if (m.role === 'tool') {
      parts.push('[tool results]\n' + m.results.map((r) => `- ${r.name}: ${r.isError ? 'FAILED: ' : ''}${r.content}`).join('\n'));
    }
    parts.push('');
  }
  parts.push('Write the next assistant turn now, following the instructions in the system prompt. Reply with the turn itself only, without a "[assistant]" label.');
  return parts.join('\n');
}

function findResult(stdout) {
  const text = stdout.trim();
  if (!text) return null;
  const pick = (v) => (Array.isArray(v) ? [...v].reverse().find((x) => x?.type === 'result') : v?.type === 'result' || 'result' in (v || {}) ? v : null);
  try { return pick(JSON.parse(text)) || null; } catch { /* maybe line-delimited */ }
  for (const line of text.split('\n').reverse()) {
    try { const v = pick(JSON.parse(line)); if (v) return v; } catch { /* not JSON */ }
  }
  return null;
}

function classify(detail, subtype) {
  const d = String(detail);
  if (/not logged in|\/login|please run .?claude.? (auth )?login|invalid api key|authentication|oauth token|credentials|unauthori[sz]ed|\b401\b/i.test(d)) {
    return new ClaudeCodeError('not-logged-in', 'Claude Code is not signed in: run `claude` once in a terminal and log in with your Claude account.');
  }
  if (/usage limit|hit your limit|limit reached|out of (extra )?usage|credit balance|resets? (at )?\d|weekly limit/i.test(d)) {
    return new ClaudeCodeError('usage-limit', `Claude plan usage limit reached (${d.replace(/\s+/g, ' ').slice(0, 160)}). The bots resume when it resets.`);
  }
  if (/rate.?limit|\b429\b|overloaded|\b529\b|too many requests/i.test(d)) {
    return new ClaudeCodeError('rate-limit', 'Claude is rate limiting or overloaded right now; retrying shortly.');
  }
  if (/prompt is too long|context (length|window)|too many tokens/i.test(d)) {
    return new ClaudeCodeError('context', `Prompt is too long for the model: ${d.slice(0, 200)}`);
  }
  return new ClaudeCodeError('cli-error', `Claude Code failed${subtype ? ` (${subtype})` : ''}: ${d.replace(/\s+/g, ' ').slice(0, 300)}`);
}

function notInstalled(cliPath) {
  return new ClaudeCodeError('not-installed', `Claude Code CLI not found at "${cliPath}": install it from https://claude.com/claude-code (or set the CLI path in Settings).`);
}

function spawnError(err, cliPath) {
  if (err?.code === 'ENOENT' || err?.code === 'EACCES') return notInstalled(cliPath);
  return new ClaudeCodeError('cli-error', `Could not start Claude Code: ${err?.message || err}`);
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

function killTree(child, platform) {
  if (!child || child.exitCode !== null || child.pid == null) return;
  try {
    if (platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } } // whole process group (spawned detached)
  } catch { /* already gone */ }
}

/**
 * Decides how to start the CLI. On Windows the npm install is `claude.cmd` (only startable through
 * cmd.exe, which Node demands shell:true for) while the native installer gives `claude.exe`
 * (started directly, no shell). A bare "claude" is looked up on PATH, preferring .exe.
 */
export function resolveSpawn(cliPath, args, platform = process.platform, env = process.env) {
  if (platform !== 'win32') return { command: cliPath, args, shell: false };
  let exe = cliPath;
  if (!/\.(exe|cmd|bat|com)$/i.test(exe)) {
    const dirs = exe.includes('\\') || exe.includes('/') ? [''] : String(env.PATH || env.Path || '').split(';').filter(Boolean);
    const found = [];
    for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
      for (const dir of dirs) {
        const p = dir ? path.win32.join(dir, exe + ext) : exe + ext;
        try { if (fs.existsSync(p)) { found.push(p); break; } } catch { /* ignore */ }
      }
      if (found.length) break;
    }
    exe = found[0] || exe + '.cmd'; // npm's shim is the usual one; a missing file gives "not recognized"
  }
  if (/\.(cmd|bat)$/i.test(exe)) {
    const q = (s) => (/^[A-Za-z0-9._\-:\\/]+$/.test(s) ? s : `"${String(s).replace(/"/g, '""')}"`);
    return { command: [exe, ...args].map(q).join(' '), args: [], shell: true };
  }
  return { command: exe, args, shell: false };
}

let tempDirs = null;
function getTempDirs() {
  if (tempDirs && fs.existsSync(tempDirs.work) && fs.existsSync(tempDirs.files)) return tempDirs;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minecraft-ai-claude-code-'));
  tempDirs = { root, work: path.join(root, 'work'), files: path.join(root, 'files') }; // work stays empty
  fs.mkdirSync(tempDirs.work);
  fs.mkdirSync(tempDirs.files);
  process.once('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  return tempDirs;
}
