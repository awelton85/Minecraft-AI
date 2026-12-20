// Challenge-suite harness: server console, arenas, bot lifecycle and metrics.
// Bots are created the way BotRunner creates them (same plugins, same Movements, same reflexes) and skills run
// through the real registry with a ctx shaped like Agent.skillContext(). No LLM is involved: each course is a
// small fixed script of skill calls, standing in for a model that follows the skills' own advice.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeBot, FakeMemory, mc as smokeMc } from '../skills.smoke.mjs';
import { getSkill } from '../../src/skills/index.js';
import { getMovements, applyPhysicsFix } from '../../src/skills/util.js';
import { BotRunner } from '../../src/bot/BotRunner.js';
import { Vec3 } from 'vec3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_SETTINGS = JSON.parse(readFileSync(path.join(ROOT, 'config', 'settings.default.json'), 'utf8'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VERBOSE = !!process.env.CHAL_VERBOSE;

// ------------------------------------------------------------------ console
export async function mc(cmd) {
  if (VERBOSE) console.log('   [mc]', cmd);
  await smokeMc(cmd);
}
/** Gamerules are snake_case on 1.21.11+ and camelCase before; send both, one of them just errors. */
export async function gamerule(snake, camel, value) {
  await mc(`gamerule ${snake} ${value}`);
  if (camel) await mc(`gamerule ${camel} ${value}`);
}

const MAX_FILL = 32768; // default max_block_modifications
/** fill that splits volumes over the server's block-modification limit into y (then x) slabs. */
export async function fill(x1, y1, z1, x2, y2, z2, block, mode = '') {
  const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
  const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
  const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
  const layer = (bx - ax + 1) * (bz - az + 1);
  if (layer > MAX_FILL) { // split along x
    const step = Math.max(1, Math.floor(MAX_FILL / (bz - az + 1)));
    for (let x = ax; x <= bx; x += step) await fill(x, ay, az, Math.min(bx, x + step - 1), by, bz, block, mode);
    return;
  }
  const ys = Math.max(1, Math.floor(MAX_FILL / layer));
  for (let y = ay; y <= by; y += ys) await mc(`fill ${ax} ${y} ${az} ${bx} ${Math.min(by, y + ys - 1)} ${bz} ${block}${mode ? ' ' + mode : ''}`);
}

// ------------------------------------------------------------------ settings / ctx
export function makeSettings() {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.owners = ['ChalOwner'];
  return s;
}

/** Positions of hostile/any mobs by name within `r` of `p`, as seen by the bot. */
export function mobsNear(bot, names, p, r) {
  const set = new Set([].concat(names));
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.position && set.has(e.name) && e.position.distanceTo(p) <= r && e.isValid !== false);
}

// ------------------------------------------------------------------ one bot in an attempt
export class BotHandle {
  constructor(attempt, username) {
    this.attempt = attempt;
    this.username = username;
    this.settings = makeSettings();
    this.memory = new FakeMemory();
    this.calls = [];
    this.notes = [];
    this.currentAction = null;
    this.m = null;
  }

  async connect() {
    const { bot, mcData } = await makeBot(this.username);
    this.bot = bot;
    this.mcData = mcData;
    // ---- what BotRunner.onSpawned does
    applyPhysicsFix(bot);
    const moves = getMovements({ bot, settings: this.settings });
    bot.pathfinder.setMovements(moves);
    if (bot.pvp) bot.pvp.movements = moves;
    bot.pathfinder.thinkTimeout = 10_000;
    bot.pathfinder.tickTimeout = 20;
    // Reflexes: the real BotRunner.setupReflexes code, run against a stand-in runner/agent.
    const self = this;
    const fakeRunner = {
      settings: this.settings,
      log: { info: (...a) => self.note('reflex: ' + a.join(' ')), warn: (...a) => self.note('reflex warn: ' + a.join(' ')), debug: () => {} },
      agent: {
        get currentAction() { return self.currentAction; },
        notify: (text, opts = {}) => self.onNotify(text, opts),
      },
    };
    this.runner = fakeRunner;
    BotRunner.prototype.setupReflexes.call(fakeRunner, bot);
    this.cancelReflexFight = () => { clearTimeout(fakeRunner._reflexTimer); fakeRunner._reflexTimer = null; };

    bot.on('death', () => {
      if (!this.m?.active) return;
      this.m.deaths++;
      this.note(`DIED at ${fmt(this.m.lastPos)} (${fakeRunner._lastDamage || 'unknown'})`);
      this.abortAction('you died');
    });
    bot.on('health', () => {
      const m = this.m;
      if (!m?.active) { if (m) m.lastHealth = bot.health; return; }
      if (bot.health < m.lastHealth) m.damage += m.lastHealth - bot.health;
      m.lastHealth = bot.health;
      m.minHealth = Math.min(m.minHealth, bot.health);
    });
    bot.on('forcedMove', () => { if (this.m?.active) this.m.forcedMoves++; });
    bot.on('physicsTick', () => {
      const m = this.m;
      if (!m?.active || !bot.entity) return;
      const p = bot.entity.position;
      if (bot.entity.isInLava) m.lavaTicks++;
      if (m.lastPos) {
        const d = Math.hypot(p.x - m.lastPos.x, p.z - m.lastPos.z);
        if (d < 4) m.walked += d; // ignore teleports
      }
      m.minY = Math.min(m.minY, p.y);
      m.lastPos = p.clone();
      if (bot.oxygenLevel !== undefined) m.minOxygen = Math.min(m.minOxygen, bot.oxygenLevel);
    });
    bot.on('end', (r) => { if (this.m?.active) this.note(`disconnected: ${r}`); });
    bot.on('kicked', (r) => { if (this.m?.active) this.note(`kicked: ${JSON.stringify(r).slice(0, 120)}`); });
    return this;
  }

  onNotify(text, opts) {
    if (!this.m?.active) return;
    this.m.notifies.push(text.slice(0, 100));
    if (/^DANGER/.test(text)) this.m.dangerNotices++;
    // Agent.notify: abortAny always aborts; urgent aborts interruptible actions.
    if (opts.abortAny || (opts.urgent && this.currentAction?.interruptible)) this.abortAction('interrupted: ' + text.slice(0, 60), true);
  }

  abortAction(reason, interrupt = false) {
    const a = this.currentAction;
    if (!a) return;
    if (interrupt) { this.m.interrupts++; a.interrupted = reason; }
    a.controller.abort(new Error(reason));
  }

  note(s) {
    this.notes.push(`${this.attempt.elapsed()}s ${s}`);
    if (VERBOSE) console.log(`   [${this.username}] ${s}`);
  }

  resetMetrics() {
    const bot = this.bot;
    if (process.env.CHAL_TRACE && !this._trace) {
      // debug: position + pathfinder state every 2 s
      this._trace = setInterval(() => {
        if (!this.m?.active || !bot.entity) return;
        const p = bot.entity.position, o = this.attempt.o;
        const pf = bot.pathfinder;
        const held = Object.entries(bot.controlState ?? {}).filter(([, v]) => v).map(([k]) => k).join('+');
        console.log(`   [trace ${this.username}] rel ${(p.x - o.x).toFixed(1)} ${(p.y - o.y).toFixed(1)} ${(p.z - o.z).toFixed(1)} hp ${Math.round(bot.health)} ${pf?.isMining?.() ? 'MINING ' : ''}${pf?.isBuilding?.() ? 'BUILDING ' : ''}${pf?.isMoving?.() ? 'moving ' : ''}${held} ${bot.heldItem?.name ?? ''} ${bot.targetDigBlock ? 'dig@' + bot.targetDigBlock.position : ''}`);
      }, 2000);
    }
    this.m = {
      active: true, deaths: 0, damage: 0, minHealth: bot.health, lastHealth: bot.health, forcedMoves: 0, lavaTicks: 0,
      unsticks: 0, stuckFails: 0, hung: 0, thrown: 0, walked: 0, minY: bot.entity.position.y, lastPos: bot.entity.position.clone(),
      minOxygen: bot.oxygenLevel ?? 20, notifies: [], dangerNotices: 0, interrupts: 0,
    };
  }

  /**
   * Run one skill like Agent.runTool does: own AbortController, hard timeout (actionTimeoutSeconds), a deadline
   * 10 s before it, and a hang guard 15 s after it. Never throws (except when the attempt itself was aborted);
   * returns { ok, out, err, code, ms, hung }.
   */
  async call(name, args = {}, { timeoutS } = {}) {
    const t = this.attempt;
    if (t.aborted) throw new AttemptAbort();
    const skill = getSkill(name);
    if (!skill) throw new Error(`no such skill ${name}`);
    const bot = this.bot;
    this.cancelReflexFight();
    if (name !== 'attack' && bot?.pvp?.target) { try { bot.pvp.stop(); } catch { /* ignore */ } }
    const tS = Math.max(10, timeoutS ?? this.settings.agent.actionTimeoutSeconds ?? 180);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${tS}s`)), tS * 1000);
    const action = { name, controller, interruptible: Boolean(skill.interruptible) };
    this.currentAction = action;
    const deadline = Date.now() + Math.max(5, tS - 10) * 1000;
    const ctx = {
      deadline, timeLeftMs: () => Math.max(0, deadline - Date.now()),
      bot, mcData: this.mcData, signal: controller.signal,
      log: (msg) => {
        if (/unstick attempt/.test(msg)) { this.m.unsticks++; this.note('unstick attempt'); }
        if (VERBOSE) console.log(`   [${this.username} log] ${msg}`);
      },
      say: async (text) => { this.note(`says: ${text}`); },
      memory: this.memory, settings: this.settings, character: { name: this.username, username: this.username },
      manager: { botUsernames: () => t.handles.map((h) => h.username), isBotUsername: (u) => t.handles.some((h) => h.username === u) },
    };
    const t0 = Date.now();
    let hang;
    const rec = { name, args, t: t.elapsed() };
    try {
      const guard = new Promise((_, rej) => { hang = setTimeout(() => rej(Object.assign(new Error(`did not finish within ${tS + 15}s`), { hung: true })), (tS + 15) * 1000); });
      const out = await Promise.race([skill.run(ctx, args), guard]);
      Object.assign(rec, { ok: true, out: String(out ?? 'Done.') });
    } catch (err) {
      Object.assign(rec, { ok: false, err: err?.message ?? String(err), code: err?.code, errName: err?.name });
      if (err?.hung) { rec.hung = true; this.m.hung++; }
      else if (err?.name !== 'SkillError') { rec.thrown = true; this.m.thrown++; rec.stack = String(err?.stack ?? '').split('\n').slice(0, 4).join(' | '); }
      if (err?.code === 'stuck' || /Got stuck/.test(err?.message ?? '')) this.m.stuckFails++;
      if (controller.signal.aborted) rec.abortReason = controller.signal.reason?.message;
    } finally {
      clearTimeout(timer);
      clearTimeout(hang);
      if (this.currentAction === action) this.currentAction = null;
    }
    rec.ms = Date.now() - t0;
    this.calls.push(rec);
    if (VERBOSE || process.env.CHAL_CALLS) console.log(`   [${this.username}] ${rec.ok ? 'ok  ' : 'FAIL'} ${name}(${JSON.stringify(args)}) ${rec.ms}ms -> ${(rec.out ?? rec.err ?? '').slice(0, 220)}`);
    if (t.aborted) throw new AttemptAbort();
    return rec;
  }

  pos() { return this.bot.entity.position; }
  count(re) {
    const r = typeof re === 'string' ? new RegExp(`^${re}$`) : re;
    return this.bot.inventory.items().filter((i) => r.test(i.name)).reduce((a, i) => a + i.count, 0);
  }

  async quit() {
    if (this.m) this.m.active = false;
    clearInterval(this._trace);
    const bot = this.bot;
    if (!bot) return;
    try { bot.pathfinder?.setGoal(null); bot.pvp?.stop(); bot.clearControlStates(); } catch { /* ignore */ }
    await new Promise((res) => {
      const to = setTimeout(res, 4000);
      bot.once('end', () => { clearTimeout(to); res(); });
      try { bot.quit('challenge done'); } catch { clearTimeout(to); res(); }
    });
  }
}

export class AttemptAbort extends Error { constructor() { super('attempt aborted'); this.name = 'AttemptAbort'; } }

const fmt = (p) => (p ? `${p.x.toFixed(1)} ${p.y.toFixed(1)} ${p.z.toFixed(1)}` : '?');
let sentinelSeq = 0;
const SENTINELS = ['gold_block', 'diamond_block', 'emerald_block'];

// ------------------------------------------------------------------ an attempt at a course
/**
 * A course's coordinates are relative to its region origin `o` (standing level y=0; the default floor is at y=-1).
 * The default arena is a barrier "tub" (bottom at y=-6, walls up to y=H) filled with stone from y=-5 to y=-2 and
 * `floor` at y=-1, so a bot can neither fall out nor dig out of its course.
 */
export class Attempt {
  constructor(course, origin, index) {
    this.course = course;
    this.o = origin;
    this.index = index;
    this.handles = [];
    this.aborted = false;
    this.t0 = Date.now();
    this.result = {};
  }
  elapsed() { return ((Date.now() - (this.tStart ?? this.t0)) / 1000).toFixed(1); }
  /** absolute block coords of a course-relative position */
  p(dx, dy, dz) { return { x: this.o.x + dx, y: this.o.y + dy, z: this.o.z + dz }; }
  P(dx, dy, dz) { const a = this.p(dx, dy, dz); return `${a.x} ${a.y} ${a.z}`; }
  async fill(a, b, block, mode) { const A = this.p(...a), B = this.p(...b); await fill(A.x, A.y, A.z, B.x, B.y, B.z, block, mode); }
  async set(a, block) { await mc(`setblock ${this.P(...a)} ${block}`); }
  get bot() { return this.handles[0]?.bot; }
  get h() { return this.handles[0]; }
  /** block name the (first) bot sees at a course-relative position */
  blockName(dx, dy, dz, h = this.h) { const a = this.p(dx, dy, dz); return h.bot.blockAt(new Vec3(a.x, a.y, a.z))?.name; }

  size() { return this.course.size ?? { x: 16, y: 16, z: 16 }; }

  async clearRegion() {
    const { x: W, y: H, z: D } = this.size();
    const ex = this.course.extent ?? { below: 6 };
    await this.fill([-1, -ex.below, -1], [W, H + 2, D], 'air');
    const a = this.p(-2, -ex.below - 1, -2);
    await mc(`kill @e[type=!player,x=${a.x},y=${a.y},z=${a.z},dx=${W + 3},dy=${H + ex.below + 5},dz=${D + 3}]`);
  }

  async tub({ floor = 'smooth_stone', fillBelow = 'stone', roof = null } = {}) {
    const { x: W, y: H, z: D } = this.size();
    await this.fill([-1, -6, -1], [W, -6, D], 'barrier');
    await this.fill([-1, -5, -1], [W, H, -1], 'barrier');
    await this.fill([-1, -5, D], [W, H, D], 'barrier');
    await this.fill([-1, -5, 0], [-1, H, D - 1], 'barrier');
    await this.fill([W, -5, 0], [W, H, D - 1], 'barrier');
    await this.fill([0, -5, 0], [W - 1, -2, D - 1], fillBelow);
    await this.fill([0, -1, 0], [W - 1, -1, D - 1], floor);
    if (roof) await this.fill([0, roof.y, 0], [W - 1, roof.y, D - 1], roof.block ?? 'stone');
  }

  /** Waits until bot `h` sees `name` at the course-relative position. */
  async waitBlock(rel, name, ms = 20000, h = this.h) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.blockName(...rel, h) === name) return true;
      await sleep(150);
    }
    return false;
  }

  /** Server ordering barrier: set a fresh sentinel block in the tub wall and wait until the bot sees it. */
  async sync(h = this.h) {
    const { x: W, y: H } = this.size();
    const s = SENTINELS[sentinelSeq++ % SENTINELS.length];
    await this.set([W, H + 1, -1], s);
    if (!(await this.waitBlock([W, H + 1, -1], s, 30000, h))) throw new Error('sync: server did not apply build commands within 30s');
  }

  /** New bot (fresh connection), parked in spectator mode above the region so its chunks load. */
  async newBot(suffix = '') {
    const base = `Chal${this.course.id}`.slice(0, 13);
    const username = `${base}${this.index}${suffix}`.slice(0, 16);
    const h = new BotHandle(this, username);
    this.handles.push(h);
    await mc(`kick ${username}`).catch(() => {});
    await h.connect();
    return h;
  }

  async park(h, rel) {
    await mc(`gamemode spectator ${h.username}`);
    await mc(`tp ${h.username} ${this.P(...rel)}`);
    await this.waitNear(h, this.p(...rel), 20000);
    await withTimeout(h.bot.waitForChunksToLoad(), 60000).catch(() => {});
  }

  async waitNear(h, a, ms = 15000, r = 2) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const p = h.bot.entity?.position;
      if (p && Math.abs(p.x - (a.x + 0.5)) < r && Math.abs(p.z - (a.z + 0.5)) < r && Math.abs(p.y - a.y) < r + 1) return true;
      await sleep(150);
    }
    return false;
  }

  /**
   * Put bot `h` into the course: survival, teleported to `rel` (block coords; stands at its centre), empty
   * inventory plus `items` ([name, count] pairs), full health and food, then start its metrics.
   */
  async place(h, rel, { items = [], yaw = 0, survival = true } = {}) {
    const n = h.username;
    await mc(`effect clear ${n}`);
    const a = this.p(...rel);
    await mc(`tp ${n} ${a.x + 0.5} ${a.y} ${a.z + 0.5} ${yaw} 0`);
    await mc(`gamemode ${survival ? 'survival' : 'creative'} ${n}`);
    await mc(`clear ${n}`);
    await mc(`effect give ${n} instant_health 1 4 true`);
    await mc(`effect give ${n} saturation 1 20 true`);
    await mc(`effect give ${n} resistance 2 4 true`); // no damage while settling after the teleport
    for (const [item, count] of items) await mc(`give ${n} ${item} ${count ?? 1}`);
    await this.waitNear(h, a, 15000, 0.6);
    const end = Date.now() + 8000;
    while (items.length && Date.now() < end && h.bot.inventory.items().length === 0) await sleep(150);
    await sleep(2200); // let physics settle (onGround) and the resistance run out
    h.bot.clearControlStates();
    h.resetMetrics();
  }

  /** Mark the course start (time-to-success is measured from here). */
  go() { this.tStart = Date.now(); }
  succeed(extra = {}) { this.result.success = true; this.result.timeS = (Date.now() - this.tStart) / 1000; Object.assign(this.result, extra); }
  fail(reason, extra = {}) { this.result.success = false; this.result.reason = reason; Object.assign(this.result, extra); }
}

export function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

export const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
