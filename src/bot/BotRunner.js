import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import pvpPkg from 'mineflayer-pvp';
import toolPkg from 'mineflayer-tool';
import { loader as autoEat } from 'mineflayer-auto-eat';
import armorManager from 'mineflayer-armor-manager';
import minecraftData from 'minecraft-data';
import { Agent } from '../agent/Agent.js';
import { applyPhysicsFix, getMovements } from '../skills/util.js';
import { fightOdds, fleeFrom, RANGED_MOBS } from '../skills/combat.js';

const { pathfinder, Movements } = pathfinderPkg;

// Kick reasons where reconnecting quickly is pointless.
const SLOW_RETRY_KICKS = /banned|whitelist|white-listed|outdated|incompatible|unsupported|version/i;
const DUPLICATE_LOGIN = /logged in from another location|duplicate|already (online|connected)/i;

/**
 * Owns the Minecraft connection for one character: connects, loads plugins, wires reflexes and
 * chat into the Agent, and reconnects with exponential back-off whenever the connection drops.
 */
export class BotRunner {
  constructor({ character, settingsManager, manager, memory, log }) {
    this.character = character;
    this.sm = settingsManager;
    this.manager = manager;
    this.memory = memory;
    this.log = log;
    this.bot = null;
    this.mcData = null;
    this.state = 'stopped';     // stopped | connecting | connected | reconnecting | error
    this.wantRunning = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.lastError = null;
    this.chatQueue = Promise.resolve();
    this.lastStatusEmit = 0;
    this.agent = new Agent({ runner: this, character, settingsManager, memory, manager, log });
    this.agent.on('thought', (text) => manager.emit('thought', { ts: Date.now(), bot: character.name, text }));
  }

  get settings() { return this.sm.settings; }

  isReady() {
    return this.state === 'connected' && Boolean(this.bot?.entity);
  }

  async start() {
    if (this.wantRunning) return;
    this.wantRunning = true;
    this.reconnectAttempts = 0;
    this.memory.markSessionStart();
    this.agent.start();
    this.connect();
  }

  async stop() {
    this.wantRunning = false;
    clearTimeout(this.reconnectTimer);
    this.agent.abortAction('bot stopping');
    this.disconnect('Stopped from dashboard');
    this.setState('stopped');
  }

  /** Live profile edit (personality, goal, voice): no reconnect needed. */
  updateProfile(profile) {
    this.character = profile;
    this.agent.character = profile;
    this.emitStatus(true);
  }

  async shutdown() {
    await this.stop();
    await this.agent.stop({ summarize: true });
    await this.memory.save().catch(() => {});
  }

  // ------------------------------------------------------------------ connection
  connect() {
    clearTimeout(this.reconnectTimer);
    if (!this.wantRunning) return;
    const s = this.settings.server || {};
    this.setState(this.reconnectAttempts ? 'reconnecting' : 'connecting');
    this.log.info(`Connecting to ${s.host}:${s.port} as ${this.character.username}...`);

    let bot;
    try {
      bot = mineflayer.createBot({
        host: s.host || '127.0.0.1',
        port: Number(s.port) || 25565,
        username: this.character.username,
        auth: s.auth || 'offline',
        version: !s.version || s.version === 'auto' ? false : s.version,
        hideErrors: true,
        checkTimeoutInterval: 60_000,
        respawn: true, // a dead bot that never respawns can't do anything (and can't even reconnect)
      });
    } catch (e) {
      // e.g. "unsupported protocol version" for a bad Game version setting.
      this.lastError = `Cannot start the connection: ${e.message}. Check Settings -> Server connection (leave Game version on "auto").`;
      this.log.error(this.lastError);
      this._kickReason = e.message; // unsupported/version -> slow retry
      this.bot = null;
      this.onDisconnected(null, e.message);
      return;
    }
    this.bot = bot;
    let ended = false;

    const spawnTimeout = setTimeout(() => {
      if (this.bot === bot && !bot.entity) {
        this.log.warn('No spawn within 60s, retrying');
        bot.end('spawn timeout');
      }
    }, 60_000);

    bot.loadPlugin(pathfinder);
    bot.loadPlugin(collectBlockPkg.plugin);
    bot.loadPlugin(pvpPkg.plugin);
    bot.loadPlugin(toolPkg.plugin);
    bot.loadPlugin(autoEat);
    bot.loadPlugin(armorManager);

    bot.once('spawn', () => {
      clearTimeout(spawnTimeout);
      if (this.bot !== bot) return; // stale bot from an earlier connection
      this.onSpawned(bot);
    });
    bot.on('kicked', (reason) => {
      if (this.bot !== bot) return;
      const text = flattenReason(reason);
      this.lastError = `Kicked: ${text}`;
      this.log.warn(this.lastError);
      this._kickReason = text;
    });
    bot.on('error', (err) => {
      if (this.bot !== bot) return;
      this.lastError = describeConnError(err, s);
      this.log.warn(`Connection error: ${this.lastError}`);
    });
    bot.on('end', (reason) => {
      if (ended) return;
      ended = true;
      clearTimeout(spawnTimeout);
      try { this._retreatAbort?.abort(new Error('disconnected')); } catch { /* ignore */ }
      this.onDisconnected(bot, reason);
    });
  }

  /** Ends the current connection. The bot object is detached first so its late events are ignored. */
  disconnect(reason) {
    const bot = this.bot;
    if (!bot) return;
    this.bot = null;
    clearInterval(this._statusTimer);
    clearInterval(this._watchdog);
    clearTimeout(this._stableTimer);
    try { bot.pathfinder?.setGoal(null); } catch { /* ignore */ }
    try { bot.quit(reason); } catch { /* ignore */ }
    try { bot.end(reason); } catch { /* ignore */ }
  }

  onDisconnected(bot, reason) {
    if (this.bot !== bot) return; // an old connection finishing after a newer one started
    const wasConnected = this.state === 'connected';
    clearInterval(this._statusTimer);
    clearInterval(this._watchdog);
    clearTimeout(this._stableTimer);
    this.agent.abortAction('disconnected');
    this.bot = null;
    if (!this.wantRunning) { this.setState('stopped'); return; }

    const kick = this._kickReason || '';
    this._kickReason = null;
    const rc = this.settings.reconnect || {};
    if (rc.enabled === false) {
      this.setState('error');
      this.log.warn(`Disconnected (${reason}); auto-reconnect is disabled.`);
      return;
    }
    this.reconnectAttempts++;
    const base = (rc.initialDelaySeconds ?? 3) * 1000;
    const max = (rc.maxDelaySeconds ?? 60) * 1000;
    let delay = Math.min(max, base * 2 ** Math.min(this.reconnectAttempts - 1, 6));
    if (SLOW_RETRY_KICKS.test(kick) || DUPLICATE_LOGIN.test(kick)) delay = Math.max(delay, max);
    delay += Math.floor(Math.random() * 1000);
    this.log.info(`Disconnected (${kick || reason || 'connection lost'}). Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts}).`);
    if (wasConnected) this.agent.notify('You were disconnected from the server and are reconnecting.', { passive: true });
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  onSpawned(bot) {
    this.mcData = minecraftData(bot.version);
    this.lastError = null;
    // Only forget the back-off once the connection has proven stable (a kick right after spawn,
    // e.g. duplicate login, must keep backing off).
    this._stableTimer = setTimeout(() => { if (this.bot === bot) this.reconnectAttempts = 0; }, 30_000);
    this.setState('connected');
    this.log.info(`Spawned in world (Minecraft ${bot.version}) at ${fmtPos(bot.entity.position)}`);

    applyPhysicsFix(bot); // client/server hitbox width mismatch -> rubber-banding against walls
    // Same Movements the skills use: protected blocks (player builds, containers, beds...) are never
    // dug, and only cheap junk is used for scaffolding - including during reflex fights.
    const moves = getMovements({ bot, settings: this.settings, memory: this.memory });
    bot.pathfinder.setMovements(moves);
    if (bot.pvp) bot.pvp.movements = moves; // otherwise pvp swaps in its own default Movements
    bot.pathfinder.thinkTimeout = 10_000;
    bot.pathfinder.tickTimeout = 20;

    this.setupReflexes(bot);
    this.setupChat(bot);

    let lastPos = null;
    bot.on('death', () => {
      try { this._retreatAbort?.abort(new Error('died')); } catch { /* ignore */ }
      const pos = lastPos || bot.entity?.position;
      const dimension = dimName(bot);
      if (pos) this.memory.recordDeath({ x: pos.x, y: pos.y, z: pos.z, dimension, cause: this._lastDamage || 'unknown' });
      this.agent.abortAction('you died');
      this.agent.notify(`You DIED${pos ? ` at ${fmtPos(pos)} (${dimension})` : ''}${this._lastDamage ? ` (${this._lastDamage})` : ''}. Your items dropped there and despawn after ~5 minutes. You respawned.`, { urgent: true });
    });
    bot.on('respawn', () => this.emitStatus(true));
    bot.on('health', () => this.emitStatus());
    bot.on('move', () => { if (bot.entity) lastPos = bot.entity.position.clone(); });

    this._statusTimer = setInterval(() => this.emitStatus(true), 3000);
    // Watchdog: a connection that stops ticking without 'end' would leave us frozen.
    let lastTick = Date.now();
    bot.on('physicsTick', () => { lastTick = Date.now(); });
    this._watchdog = setInterval(() => {
      if (Date.now() - lastTick > 45_000 && this.bot === bot) {
        this.log.warn('No game ticks for 45s - forcing reconnect');
        try { bot.end('watchdog'); } catch { /* ignore */ }
      }
    }, 15_000);

    const welcome = this.memory.data.stats.sessions > 1 ? 'You reconnected to the world.' : 'You just joined the world for the first time.';
    this.agent.notify(welcome, { passive: true }); // context only: joining is not a reason to start working
    this.emitStatus(true);
  }

  setupReflexes(bot) {
    const r = this.settings.reflexes || {};
    try {
      if (r.autoEat !== false) {
        bot.autoEat.setOpts({ minHunger: 14, strictErrors: false, bannedFood: ['rotten_flesh', 'pufferfish', 'chorus_fruit', 'poisonous_potato', 'spider_eye'] });
        bot.autoEat.enableAuto();
      }
    } catch (e) { this.log.warn('auto-eat setup failed:', e.message); }
    try {
      if (r.autoArmor !== false && bot.armorManager) bot.armorManager.equipAll?.();
    } catch (e) { this.log.debug('armor setup:', e.message); }

    // Never swap the weapon for food in the middle of a fight (auto-eat would equip bread and time out):
    // auto-eat is paused while mineflayer-pvp is attacking (reflex fights and the attack skill).
    if (r.autoEat !== false && bot.autoEat) {
      bot.on('startedAttacking', () => { try { bot.autoEat.cancelEat?.(); bot.autoEat.disableAuto(); } catch { /* ignore */ } });
      bot.on('stoppedAttacking', () => { try { bot.autoEat.enableAuto(); } catch { /* ignore */ } });
    }

    // Self defence: when hurt by a hostile and not busy, fight back - or, when the fight is clearly lost
    // (retreat rule, fightOdds), run; when weak, tell the agent.
    let lastDefense = 0;
    bot.on('entityHurt', (entity) => {
      if (entity !== bot.entity) return;
      // melee attackers are close; archers (skeleton, pillager, blaze...) shoot from up to ~24 blocks
      const attacker = nearestHostile(bot, 6) ?? nearestShooter(bot, 24);
      const far = attacker && attacker.position.distanceTo(bot.entity.position) > 6;
      this._lastDamage = attacker ? `attacked by ${attacker.name}` : 'took damage';
      const now = Date.now();
      if (now - lastDefense < 4000) return;
      lastDefense = now;
      const action = this.agent.currentAction;
      // waiting / following / exploring is as good as idle: interrupt it and defend (otherwise the bot stands in
      // `wait` while a mob kills it, until the model gets round to reacting)
      const idle = !action || Boolean(action.interruptible);
      const selfDefense = r.selfDefense !== false;
      // Getting away / healing must not be cut short by the warning that asked for it.
      const safeAction = action && SAFETY_ACTIONS.has(action.name);
      if (bot.health <= 6 || (far && bot.health <= 8 && action && !safeAction)) {
        // Whatever the cause (mob, arrow, lava, drowning, fall, hunger): stop and deal with it.
        const cause = attacker ? `a ${attacker.name} is attacking you${far ? ` from ${Math.round(attacker.position.distanceTo(bot.entity.position))} blocks away` : ''}` : `you are taking damage (${describeHazard(bot)})`;
        this.agent.notify(`DANGER: health ${Math.round(bot.health)}/20 and ${cause}. Get safe or heal now!`, { abortAny: !safeAction });
        if (attacker && selfDefense && !safeAction) reflexRetreat(this, bot, `health is low (${Math.round(bot.health)}/20)`);
        return;
      }
      if (!attacker) return;
      // Retreat rule: don't start (or keep up) a reflex fight that is clearly lost: outnumbered, low health,
      // a ranged/flying attacker out of reach. Run instead and tell the agent.
      const odds = fightOdds(bot, attacker);
      if (selfDefense && idle && bot.pvp && !this._retreating) {
        if (action) {
          this._lastAttackNotice = now;
          this.agent.notify(`Stopped ${action.name}: a ${attacker.name} is attacking you (health ${Math.round(bot.health)}/20). ${odds.fight ? 'Fighting back.' : `Retreating: ${odds.reason}.`}`, { urgent: true });
        }
        if (!odds.fight) {
          if (bot.pvp.target) { try { bot.pvp.forceStop(); } catch { /* ignore */ } }
          reflexRetreat(this, bot, odds.reason);
        } else if (!bot.pvp.target) {
          this.log.info(`Defending against ${attacker.name}${far ? ' (closing in on a ranged attacker)' : ''}`);
          // an interrupted action is still unwinding (its cleanup stops pvp): start once it is gone
          const begin = Date.now();
          const startFight = () => {
            if (this.agent.currentAction) { if (Date.now() - begin < 2000) setTimeout(startFight, 100); return; }
            if (!bot.pvp.target && attacker.isValid !== false) bot.pvp.attack(attacker);
          };
          startFight();
          // Reflex fights are short; the agent decides about anything longer.
          clearTimeout(this._reflexTimer);
          const startD = attacker.position.distanceTo(bot.entity.position);
          this._reflexTimer = setTimeout(() => {
            if (bot.pvp?.target !== attacker) return;
            const d = attacker.position.distanceTo(bot.entity.position);
            try { bot.pvp.forceStop(); } catch { /* ignore */ }
            // couldn't get to the archer (fenced in, on a ledge...): get out of its line of fire instead
            if (far && d > 4 && d > startD - 4) reflexRetreat(this, bot, `can't reach the ${attacker.name} that is shooting at you`);
          }, far ? 8_000 : 15_000);
        }
      }
      // Tell the agent at most every 20 s, so a long fight doesn't trigger an LLM call every hit.
      // `urgent` interrupts waiting/following/exploring so the bot can react.
      if (now - (this._lastAttackNotice || 0) > 20_000) {
        this._lastAttackNotice = now;
        const where = far ? ` shooting from ${Math.round(attacker.position.distanceTo(bot.entity.position))} blocks away` : '';
        const advice = odds.fight ? (far ? ' Close in and kill it, or break its line of sight.' : '') : ` Don't fight this: ${odds.reason}. Flee or get to safety.`;
        this.agent.notify(`You are being attacked by a ${attacker.name}${where} (health ${Math.round(bot.health)}/20).${advice}`, { urgent: true });
      }
    });
  }

  /** A skill is taking over: the reflex fight's auto-stop timer must not cut its fight short, and a reflex retreat ends. */
  cancelReflexFight() {
    clearTimeout(this._reflexTimer);
    this._reflexTimer = null;
    this._retreatAbort?.abort(new Error('agent took over'));
  }

  setupChat(bot) {
    const me = this.character.username;
    // Read settings on every message so owner changes apply immediately.
    const accept = (username) => this.settings.listenToEveryone
      || (this.settings.owners || []).some((o) => o.toLowerCase() === username.toLowerCase())
      || this.manager.isBotUsername(username);

    bot.on('chat', (username, message) => {
      if (this.bot !== bot || !username || username === me) return;
      const isBot = this.manager.isBotUsername(username);
      // Every bot hears the chat, but only the first one forwards it to the dashboard feed.
      if (this.manager.isChatReporter(this.character.name)) {
        this.manager.emit('chat', { ts: Date.now(), bot: isBot ? username : null, from: username, text: message, kind: isBot ? 'bot' : 'player' });
      }
      if (isBot) return this.agent.onChat(username, message, { isBot: true });
      if (!accept(username)) return;
      this.agent.onChat(username, message);
    });
    bot.on('whisper', (username, message) => {
      if (this.bot !== bot || !username || username === me || !accept(username)) return;
      this.manager.emit('chat', { ts: Date.now(), bot: this.character.name, from: username, text: `(whisper) ${message}`, kind: 'player' });
      this.agent.onChat(username, message, { direct: true, isBot: this.manager.isBotUsername(username) });
    });
  }

  /** Sends chat as this bot. Splits long text, strips commands, paces messages to avoid spam kicks. */
  say(text) {
    const max = Math.min(250, this.settings.agent?.chatMaxLength || 240);
    let clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return Promise.resolve();
    const voice = this.character.voice || {};
    this.manager.emit('speech', { ts: Date.now(), bot: this.character.name, text: clean, voice });
    this.manager.emit('chat', { ts: Date.now(), bot: this.character.name, from: this.character.username, text: clean, kind: 'bot' });
    const parts = [];
    while (clean.length > max) {
      let cut = clean.lastIndexOf(' ', max);
      if (cut < max / 2) cut = max;
      parts.push(clean.slice(0, cut));
      clean = clean.slice(cut).trim();
    }
    if (clean) parts.push(clean);
    // The bot never runs commands: strip a leading '/' from every chunk, not just the first.
    const safe = parts.map((p) => p.replace(/^[\s/]+/, '')).filter(Boolean).slice(0, 6);
    this.agent.spokeThisTurn = true;
    this.chatQueue = this.chatQueue.then(async () => {
      for (const p of safe) {
        if (!this.isReady()) return;
        try { this.bot.chat(p); } catch (e) { this.log.warn('chat failed:', e.message); }
        await new Promise((r) => setTimeout(r, 1100));
      }
    }).catch(() => {});
    return this.chatQueue;
  }

  // ------------------------------------------------------------------ status
  setState(state) {
    this.state = state;
    this.emitStatus(true);
  }

  status() {
    const bot = this.bot;
    const ready = this.isReady();
    return {
      connection: this.state,
      health: ready ? Math.round(bot.health) : null,
      food: ready ? bot.food : null,
      position: ready ? { x: Math.round(bot.entity.position.x), y: Math.round(bot.entity.position.y), z: Math.round(bot.entity.position.z) } : null,
      dimension: ready ? dimName(bot) : null,
      reconnectAttempts: this.reconnectAttempts,
      ...this.agent.status(),
      lastError: this.agent.status().lastError || this.lastError,
    };
  }

  emitStatus(force = false) {
    const now = Date.now();
    if (!force && now - this.lastStatusEmit < 500) return;
    this.lastStatusEmit = now;
    this.manager.emit('status', { bot: this.character.name, status: this.status() });
  }
}

const HOSTILE = new Set(['zombie', 'skeleton', 'spider', 'cave_spider', 'creeper', 'witch', 'slime', 'husk', 'stray', 'drowned',
  'zombie_villager', 'phantom', 'pillager', 'vindicator', 'evoker', 'ravager', 'blaze', 'magma_cube', 'hoglin', 'zoglin',
  'piglin_brute', 'silverfish', 'endermite', 'guardian', 'wither_skeleton', 'bogged', 'breeze', 'vex', 'ghast']);

// Actions that already deal with danger: a DANGER warning must not abort them.
const SAFETY_ACTIONS = new Set(['flee', 'eat', 'come_up_to_surface', 'build_shelter']);

/**
 * Reflex retreat: run from the nearby hostiles for up to ~20 s, then tell the agent. Self-contained (only uses
 * runner.settings / memory / log / agent.currentAction / agent.notify), and it gives way as soon as any action starts.
 */
function reflexRetreat(runner, bot, reason) {
  if (runner._retreating || (runner.bot && runner.bot !== bot)) return;
  runner._retreating = true;
  const ac = new AbortController();
  runner._retreatAbort = ac;
  runner.log.info(`Retreating instead of fighting: ${reason}`);
  try { bot.pvp?.forceStop?.(); } catch { /* ignore */ }
  const deadline = Date.now() + 20_000;
  const ctx = {
    bot, signal: ac.signal, deadline, timeLeftMs: () => Math.max(0, deadline - Date.now()),
    settings: runner.settings, memory: runner.memory, log: () => {},
  };
  // an action may have been running when this was decided (it is being aborted): wait for it, and stop if a new one starts
  let started = false;
  const watch = setInterval(() => {
    if (runner.agent.currentAction) { if (started) ac.abort(new Error('an action took over')); } else started = true;
  }, 200);
  const go = async () => {
    const end = Date.now() + 3000;
    while (runner.agent.currentAction && Date.now() < end) await new Promise((res) => setTimeout(res, 100));
    if (runner.agent.currentAction) throw new Error('busy');
    started = true;
    return fleeFrom(ctx, 18);
  };
  go()
    .then((res) => runner.agent.notify(`You retreated instead of fighting (${reason}). ${res}`, { urgent: true }))
    .catch((e) => {
      if (!ac.signal.aborted && e.message !== 'busy') runner.agent.notify(`You tried to retreat (${reason}) but: ${e.message}`, { urgent: true });
    })
    .finally(() => {
      clearInterval(watch);
      if (!ac.signal.aborted) { try { bot.clearControlStates(); } catch { /* ignore */ } }
      runner._retreating = false;
      if (runner._retreatAbort === ac) runner._retreatAbort = null;
    });
}

function nearestShooter(bot, maxDist) {
  let best = null;
  let bestD = maxDist;
  for (const e of Object.values(bot.entities)) {
    if (!e?.position || e === bot.entity || !RANGED_MOBS.has(e.name)) continue;
    const d = e.position.distanceTo(bot.entity.position);
    if (d < bestD && canSee(bot, e)) { best = e; bestD = d; }
  }
  return best;
}

/** True when no solid block lies between the bot's eyes and the entity (so it could be shooting at us). */
function canSee(bot, e) {
  try {
    const from = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
    const to = e.position.offset(0, (e.height ?? 1.8) * 0.85, 0);
    const delta = to.minus(from);
    const dist = delta.norm();
    if (dist < 1) return true;
    const hit = bot.world.raycast(from, delta.scaled(1 / dist), dist, (b) => b.boundingBox === 'block' && !/glass|leaves|fence|bars|pane/.test(b.name));
    return !hit;
  } catch { return true; }
}

function nearestHostile(bot, maxDist) {
  let best = null;
  let bestD = maxDist;
  for (const e of Object.values(bot.entities)) {
    if (!e?.position || e === bot.entity || !HOSTILE.has(e.name)) continue;
    const d = e.position.distanceTo(bot.entity.position);
    if (d < bestD) { best = e; bestD = d; }
  }
  return best;
}

function describeHazard(bot) {
  try {
    const e = bot.entity;
    if (e.isInLava) return 'in lava';
    if (bot.oxygenLevel !== undefined && bot.oxygenLevel <= 0) return 'drowning';
    if (bot.food === 0) return 'starving';
    if (e.onFire || (e.metadata?.[0] & 0x01)) return 'on fire';
    return 'unknown cause - maybe an arrow or a fall';
  } catch { return 'unknown cause'; }
}

function dimName(bot) {
  return String(bot.game?.dimension || 'overworld').replace('minecraft:', '').replace('the_', '');
}

function fmtPos(p) {
  return `${Math.round(p.x)} ${Math.round(p.y)} ${Math.round(p.z)}`;
}

/** Minecraft 1.20.3+ sends text components as NBT ({type, value}); convert to plain JSON. */
function unNbt(n) {
  if (!n || typeof n !== 'object') return n;
  if (Array.isArray(n)) return n.map(unNbt);
  if ('type' in n && 'value' in n && Object.keys(n).length <= 2) {
    if (n.type === 'compound') return Object.fromEntries(Object.entries(n.value || {}).map(([k, v]) => [k, unNbt(v)]));
    if (n.type === 'list') return (n.value?.value || []).map((v) => unNbt(n.value?.type ? { type: n.value.type, value: v } : v));
    return n.value;
  }
  return n;
}

function flattenReason(reason) {
  reason = unNbt(reason);
  if (typeof reason === 'string') {
    try { return flattenReason(JSON.parse(reason)); } catch { return reason; }
  }
  if (!reason || typeof reason !== 'object') return String(reason ?? '');
  let out = reason.text ?? reason.translate ?? '';
  if (Array.isArray(reason.extra)) out += reason.extra.map(flattenReason).join('');
  if (Array.isArray(reason.with)) out += ' ' + reason.with.map(flattenReason).join(' ');
  if (reason.value !== undefined) out += flattenReason(reason.value);
  return out || JSON.stringify(reason);
}

function describeConnError(err, s) {
  if (err?.code === 'ECONNREFUSED') return `Server ${s.host}:${s.port} refused the connection (is the Minecraft server running?)`;
  if (err?.code === 'ETIMEDOUT' || err?.code === 'EHOSTUNREACH') return `Cannot reach ${s.host}:${s.port} (wrong IP, or firewall?)`;
  if (err?.code === 'ENOTFOUND') return `Unknown host ${s.host}`;
  return err?.message || String(err);
}
