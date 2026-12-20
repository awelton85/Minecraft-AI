#!/usr/bin/env node
// Fake `claude` CLI for tests: records argv / stdin / cwd / system prompt file and prints a JSON result
// shaped like `claude -p --output-format json`. Behaviour comes from env: STUB_DIR (where to record),
// STUB_MODE (ok | login | usage | rate | toolong | exit1 | slow | garbage | array), STUB_REPLY.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.STUB_DIR;
const args = process.argv.slice(2);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const i = args.indexOf('--system-prompt-file');
  const systemPrompt = i >= 0 ? fs.readFileSync(args[i + 1], 'utf8') : null;
  const record = { argv: args, stdin, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), systemPrompt, pid: process.pid,
    hasApiKey: 'ANTHROPIC_API_KEY' in process.env };
  fs.writeFileSync(path.join(dir, 'call.json'), JSON.stringify(record));
  const base = { type: 'result', duration_ms: 1200, num_turns: 1, session_id: 'stub-session', total_cost_usd: 0.0123,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } };
  const out = (o) => process.stdout.write(JSON.stringify(o));
  switch (process.env.STUB_MODE || 'ok') {
    case 'ok': out({ ...base, subtype: 'success', is_error: false, result: process.env.STUB_REPLY ?? 'OK' }); break;
    case 'array': process.stdout.write(JSON.stringify([{ type: 'system', subtype: 'init' }, { ...base, subtype: 'success', is_error: false, result: process.env.STUB_REPLY ?? 'OK' }])); break;
    case 'login': out({ ...base, subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }); process.exitCode = 1; break;
    case 'usage': out({ ...base, subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm (America/Chicago)" }); process.exitCode = 1; break;
    case 'rate': out({ ...base, subtype: 'error_during_execution', is_error: true, result: 'API Error: 429 rate_limit_error' }); process.exitCode = 1; break;
    case 'toolong': out({ ...base, subtype: 'success', is_error: true, result: 'Prompt is too long' }); process.exitCode = 1; break;
    case 'exit1': process.stderr.write('something exploded\n'); process.exitCode = 1; break;
    case 'garbage': process.stdout.write('not json at all'); break;
    case 'slow': setTimeout(() => out({ ...base, subtype: 'success', is_error: false, result: 'late' }), 60_000); return;
  }
});
