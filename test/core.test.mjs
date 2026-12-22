// Unit tests for the provider-neutral pieces: run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractTextToolCalls, splitThinking, OpenAICompatProvider } from '../src/llm/openai.js';
import { AnthropicProvider } from '../src/llm/anthropic.js';
import { MemoryStore } from '../src/memory/MemoryStore.js';
import { deepMerge, SettingsManager } from '../src/config.js';

const known = new Set(['collect_block', 'chat']);

test('extractTextToolCalls: fenced json block', () => {
  const r = extractTextToolCalls('Getting wood.\n```json\n{"tool_calls":[{"name":"collect_block","args":{"block":"oak_log","count":3}}]}\n```', known);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0].args, { block: 'oak_log', count: 3 });
  assert.equal(r.rest.trim(), 'Getting wood.');
});

test('extractTextToolCalls: hermes <tool_call> tags with string arguments', () => {
  const r = extractTextToolCalls('<tool_call>{"name":"chat","arguments":"{\\"text\\":\\"hi\\"}"}</tool_call>', known);
  assert.equal(r.calls[0].name, 'chat');
  assert.deepEqual(r.calls[0].args, { text: 'hi' });
});

test('extractTextToolCalls: ignores unknown tools and plain text', () => {
  assert.equal(extractTextToolCalls('```json\n{"name":"rm_rf","args":{}}\n```', known).calls.length, 0);
  assert.equal(extractTextToolCalls('Just chatting {not json}', known).calls.length, 0);
});

test('extractTextToolCalls: HTML-escaped JSON', () => {
  const r = extractTextToolCalls('```json\n{&#34;tool_calls&#34;: [{&#34;name&#34;: &#34;chat&#34;, &#34;args&#34;: {&#34;text&#34;: &#34;hi&#34;}}]}\n```', known);
  assert.deepEqual(r.calls[0].args, { text: 'hi' });
});

test('splitThinking removes <think> blocks', () => {
  const r = splitThinking('<think>plan stuff</think>Hello');
  assert.equal(r.text, 'Hello');
  assert.equal(r.thoughts, 'plan stuff');
});

const history = [
  { role: 'user', content: 'go get wood' },
  { role: 'assistant', text: 'ok', toolCalls: [{ id: 'call.1', name: 'collect_block', args: { block: 'oak_log' } }], raw: { provider: 'lmstudio', model: 'x' } },
  { role: 'tool', results: [{ id: 'call.1', name: 'collect_block', content: 'Collected 1', isError: false }] },
  { role: 'user', content: '[status] fine' },
];

test('Anthropic conversion rebuilds foreign assistant turns with matching sanitised ids', () => {
  const p = new AnthropicProvider({ apiKey: 'test', model: 'claude-opus-5-5' });
  const msgs = p.toApiMessages(history);
  assert.equal(msgs[1].content[1].type, 'tool_use');
  assert.equal(msgs[1].content[1].id, 'call_1');
  assert.equal(msgs[2].content[0].tool_use_id, 'call_1');
});

test('Anthropic conversion replays raw blocks unchanged for the same model, strips thinking on request', () => {
  const p = new AnthropicProvider({ apiKey: 'test', model: 'claude-opus-5-5' });
  const raw = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'toolu_1', name: 'chat', input: { text: 'hi' } }];
  const h = [{ role: 'user', content: 'hi' }, { role: 'assistant', text: '', toolCalls: [], raw: { provider: 'anthropic', model: 'claude-opus-5-5', content: raw } }];
  assert.deepEqual(p.toApiMessages(h)[1].content, raw);
  assert.equal(p.toApiMessages(h, { stripThinking: true })[1].content.length, 1);
});

test('OpenAI conversion: native and json tool modes', () => {
  const p = new OpenAICompatProvider({ model: 'm' });
  const tools = [{ name: 'collect_block', description: 'd', params: { type: 'object', properties: { block: { type: 'string' } }, required: ['block'] } }];
  const native = p.toApiMessages('SYS', history, 'native', tools);
  assert.equal(native[2].tool_calls[0].function.name, 'collect_block');
  assert.equal(native[3].role, 'tool');
  const json = p.toApiMessages('SYS', history, 'json', tools);
  assert.match(json[0].content, /tool_calls/);
  assert.ok(json.every((m) => m.role !== 'tool'));
  // tool results + status merge into one user message
  assert.equal(json.at(-1).role, 'user');
  assert.match(json.at(-1).content, /Tool results/);
});

test('MemoryStore persists facts and places', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-'));
  const m = await new MemoryStore('Bob', dir).load();
  const id = m.addFact('Owner likes spruce');
  m.addFact('owner likes spruce'); // duplicate ignored
  m.setPlace('Base', { x: 1.4, y: 64, z: -3 });
  await m.save();
  const m2 = await new MemoryStore('Bob', dir).load();
  assert.equal(m2.data.facts.length, 1);
  assert.equal(m2.getPlace('base').x, 1);
  assert.match(m2.toPromptText(), /spruce/);
  assert.ok(m2.removeFact(String(id)));
  assert.equal(m2.data.facts.length, 0);
});

test('MemoryStore.removeFact never mass-deletes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-'));
  const m = await new MemoryStore('Bob', dir).load();
  m.addFact('likes oak'); m.addFact('base near oak forest'); const id = m.addFact('likes banana bread');
  assert.equal(m.removeFact(''), false);
  assert.equal(m.removeFact('oak'), false); // ambiguous: matches two facts
  assert.equal(m.data.facts.length, 3);
  assert.equal(m.removeFact('banana'), true); // unique substring
  assert.equal(m.removeFact(String(id)), false); // already gone
  assert.equal(m.removeFact('LIKES OAK'), true); // exact text, any case
  assert.throws(() => m.deleteEntry('facts', 'abc'));
  assert.equal(m.data.facts.length, 1);
});

test('deepMerge replaces arrays and merges objects', () => {
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, l: [1] }, { a: { c: 3 }, l: [2] }), { a: { b: 1, c: 3 }, l: [2] });
});

test('SettingsManager first run, save and characters', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-'));
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.writeFile(path.join(root, 'config', 'settings.default.json'), JSON.stringify({ server: { port: 1 }, characters: ['Alpha_1'] }));
  const sm = await new SettingsManager(root).load();
  assert.equal(sm.characters.Alpha_1.username, 'Alpha_1');
  await sm.saveSettings({ server: { port: 2 } });
  await sm.saveCharacter({ name: 'Beta_2', personality: 'grumpy' });
  const sm2 = await new SettingsManager(root).load();
  assert.equal(sm2.settings.server.port, 2);
  assert.deepEqual(sm2.settings.characters, ['Alpha_1', 'Beta_2']);
  await assert.rejects(sm2.saveCharacter({ name: '../evil' }));
  await assert.rejects(sm2.saveCharacter({ name: 'Gamma_3', username: 'alpha_1' }), /already used/);
  await sm2.setSecret('anthropicApiKey', 'k');
  assert.deepEqual(sm2.secretsStatus(), { anthropicApiKey: true, lmstudioApiKey: false, openrouterApiKey: false });
});

// ---------------------------------------------------------------- tools and robustness (no server needed)
import { EventEmitter } from 'node:events';
import { ProgressTracker, isBasePlace, baseFloorAt, trackContext, Vec3 } from '../src/skills/util.js';
import { fightOdds } from '../src/skills/combat.js';
import { skills, getSkill, availableSkills } from '../src/skills/index.js';
import { Agent } from '../src/agent/Agent.js';
import { BotManager } from '../src/bot/BotManager.js';

test('ProgressTracker: shuttling back and forth is detected, walking and detours are not', () => {
  const run = (path, goal, stuckMs = 12000) => {
    const t = new ProgressTracker({ stuckMs, now: 0 });
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      const v = t.update(p, Math.hypot(p.x - goal.x, p.z - goal.z), false, i * 400);
      if (v) return { ...v, at: i * 400 };
    }
    return null;
  };
  const goal = { x: 20, y: 0, z: 0 };
  // two bots making room for each other: moving ~1 block every tick between three cells, forever
  const shuttle = Array.from({ length: 300 }, (_, i) => ({ x: 5 + [0, 1, 2, 1][i % 4] + 0.5, y: 64, z: 0.5 }));
  const osc = run(shuttle, goal);
  assert.ok(osc && osc.kind === 'oscillating' && osc.at <= 14000, JSON.stringify(osc));
  // the old rule (any movement > 0.6 blocks = progress) would never have fired here
  // a straight walk always makes progress
  assert.equal(run(Array.from({ length: 200 }, (_, i) => ({ x: -60 + i * 0.4, y: 64, z: 0 })), { x: 100, z: 0 }), null);
  // a long detour going AWAY from the goal around a lake (new ground all the time) is not stuck
  const detour = Array.from({ length: 150 }, (_, i) => ({ x: -i * 0.3, y: 64, z: i * 0.3 }));
  assert.equal(run(detour, goal), null);
  // standing still is plain "stuck"
  const still = run(Array.from({ length: 60 }, () => ({ x: 0.5, y: 64, z: 0.5 })), goal);
  assert.equal(still?.kind, 'stuck');
  // digging in place (pathfinder busy) counts as progress, but not forever inside a small box
  const t = new ProgressTracker({ stuckMs: 12000, now: 0 });
  let v = null, at = 0;
  for (let i = 0; i < 200 && !v; i++) { at = i * 400; v = t.update({ x: 0.5, y: 64, z: 0.5 }, 10, true, at); }
  assert.ok(v && v.kind === 'oscillating' && at >= 30000 && at <= 31000, `${JSON.stringify(v)} at ${at}`);
});

test('base places: explicit flag or base/home in the name or note; floor band is protected', () => {
  assert.ok(isBasePlace({ name: 'home' }));
  assert.ok(isBasePlace({ name: 'camp', note: 'our main base' }));
  assert.ok(isBasePlace({ name: 'x', base: true }));
  assert.ok(!isBasePlace({ name: 'iron mine' }));
  assert.ok(!isBasePlace({ name: 'home', base: false }));
  const places = [{ name: 'home', x: 100, y: 64, z: 100, dimension: 'overworld' }, { name: 'mine', x: 0, y: 64, z: 0 }];
  const bot = { game: { dimension: 'minecraft:overworld' } };
  trackContext({ bot, memory: { listPlaces: () => places }, settings: { agent: { baseProtectRadius: 12 } } });
  assert.ok(baseFloorAt(bot, new Vec3(105, 63, 104)));   // the floor
  assert.ok(baseFloorAt(bot, new Vec3(100, 60, 100)));   // foundation
  assert.ok(!baseFloorAt(bot, new Vec3(100, 64, 100)));  // the air you stand in
  assert.ok(!baseFloorAt(bot, new Vec3(100, 50, 100)));  // deep below
  assert.ok(!baseFloorAt(bot, new Vec3(120, 63, 100)));  // outside the radius
  assert.ok(!baseFloorAt(bot, new Vec3(0, 63, 0)));      // not a base
  const nether = { game: { dimension: 'the_nether' } };
  trackContext({ bot: nether, memory: { listPlaces: () => places }, settings: {} });
  assert.ok(!baseFloorAt(nether, new Vec3(100, 63, 100)));
});

test('fightOdds: retreat when outnumbered, weak, or shot at from out of reach', () => {
  const ent = (name, x, y, z) => ({ name, type: 'hostile', position: new Vec3(x, y, z), isValid: true });
  const mk = (health, ents, items = ['iron_sword']) => {
    const bot = { health, entity: { position: new Vec3(0, 64, 0) }, inventory: { items: () => items.map((name) => ({ name })) }, time: { timeOfDay: 18000 } };
    bot.entities = Object.fromEntries([bot.entity, ...ents].map((e, i) => [i, e]));
    return bot;
  };
  const z = ent('zombie', 2, 64, 0);
  assert.equal(fightOdds(mk(20, [z]), z).fight, true);
  assert.equal(fightOdds(mk(7, [z]), z).fight, false);
  const many = [z, ent('zombie', -2, 64, 1), ent('husk', 0, 64, 3)];
  assert.match(fightOdds(mk(20, many), z).reason, /outnumbered by 3/);
  const sk = ent('skeleton', 4, 70, 0);
  assert.match(fightOdds(mk(20, [sk]), sk).reason, /out of reach/);
  const sk2 = ent('skeleton', 4, 64, 0);
  assert.equal(fightOdds(mk(20, [sk2]), sk2).fight, true);
  assert.equal(fightOdds(mk(12, [z, ent('zombie', 1, 64, 2)], []), z).fight, false);
});

test('tool registry: valid schemas, retired names still callable, capability flags filter tools', () => {
  for (const s of skills) {
    assert.equal(s.params.type, 'object', s.name);
    assert.equal(typeof s.description, 'string');
    for (const r of s.params.required ?? []) assert.ok(s.params.properties[r], `${s.name}.${r}`);
  }
  assert.ok(getSkill('scan_blocks') && getSkill('message_bot'));
  assert.ok(!skills.some((s) => s.name === 'go_to_player' || s.name === 'go_to_place'));
  assert.equal(getSkill('go_to_player').name, 'go_to_player'); // alias of go_to
  const total = JSON.stringify(skills.map((s) => ({ name: s.name, description: s.description, input_schema: s.params }))).length;
  assert.ok(total < 19000, `tool definitions are ${total} chars`);
  assert.equal(availableSkills({}).length, skills.length);
  skills.push({ name: 'run_code', capabilities: ['code'], params: { type: 'object', properties: {} } });
  try {
    assert.ok(!availableSkills({}).some((s) => s.name === 'run_code'));
    assert.ok(availableSkills({ agent: { capabilities: ['code'] } }).some((s) => s.name === 'run_code'));
  } finally { skills.pop(); }
});

test('message_bot: passive delivery, interrupt, budget, dashboard feed', () => {
  const sm = Object.assign(new EventEmitter(), { settings: { owners: ['Boss'], agent: { pauseWhenOwnerAway: true } }, characters: {} });
  sm.activeCharacters = () => Object.values(sm.characters);
  const mgr = new BotManager({ settingsManager: sm, log: { error() {} }, rootDir: os.tmpdir() });
  const mkRunner = (name, username) => {
    sm.characters[name] = { name, username, personality: '', defaultGoal: '' };
    const runner = { isReady: () => true, bot: { players: { Boss: {} } }, emitStatus() {}, character: sm.characters[name] };
    runner.agent = new Agent({ runner, character: sm.characters[name], settingsManager: sm, memory: {}, manager: mgr, log: { info() {}, warn() {}, debug() {}, error() {} } });
    mgr.runners.set(name, runner);
    return runner;
  };
  const a = mkRunner('Steve', 'Steve_AI');
  const b = mkRunner('Alex', 'Alex_AI');
  const feed = [];
  mgr.on('chat', (c) => feed.push(c));
  let r = mgr.messageBot('Steve_AI', 'alex_ai', 'meet at the chest');
  assert.equal(r.recipients[0].name, 'Alex_AI');
  assert.ok(r.recipients[0].delivered);
  assert.equal(b.agent.events.length, 0); // passive: no turn triggered
  assert.match(b.agent.passiveEvents.at(-1), /Message from Steve_AI \(AI bot\): "meet at the chest"/);
  assert.equal(feed.at(-1).kind, 'bot');
  assert.match(feed.at(-1).text, /\(to Alex_AI\) meet at the chest/);
  r = mgr.messageBot('Steve_AI', 'Alex', 'lava here!', { interrupt: true });
  assert.equal(b.agent.events.length, 1); // interrupt: wakes it (owner online)
  assert.ok(mgr.messageBot('Steve_AI', 'Steve_AI', 'hi').error);
  assert.match(mgr.messageBot('Steve_AI', 'Nobody', 'hi').error, /not another AI bot.*Alex_AI/);
  // budget: bots can't ping-pong forever (per-minute cap 4, total 6 until a human speaks)
  let delivered = 2;
  for (let i = 0; i < 10; i++) if (mgr.messageBot('Steve_AI', 'all', `ping ${i}`).recipients[0].delivered) delivered++;
  assert.equal(delivered, 4);
  assert.match(mgr.messageBot('Steve_AI', 'all', 'more').recipients[0].status, /too many/);
  assert.equal(a.agent.passiveEvents.length, 0); // the sender never hears its own message
});
