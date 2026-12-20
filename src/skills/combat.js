// Combat skills (mineflayer-pvp does the fighting; we pick the weapon, bound the fight and handle aborts).
import {
  SkillError, goals, moveTo, checkAbort, sleep, fmtPos, intArg, numArg, isHostile, stopEverything, getMovements,
  withTimeout, haltPathfinder, collectDrops, formatCounts, timeLeft, PROTECTED_MOBS,
} from './util.js';
import { Vec3 } from 'vec3';

const WEAPONS = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe',
];

async function equipBestWeapon(ctx) {
  const bot = ctx.bot;
  const items = bot.inventory.items();
  for (const w of WEAPONS) {
    const it = items.find((i) => i.name === w);
    if (it) {
      if (bot.heldItem?.type !== it.type) {
        try { await withTimeout(ctx, bot.equip(it, 'hand'), 5000, 'Equipping weapon'); } catch (e) { if (e.message === 'Aborted') throw e; }
      }
      return it.name;
    }
  }
  return null;
}

const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');

function nearbyMobTypes(bot, maxDist) {
  const me = bot.entity.position;
  const c = {};
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || e.type === 'player' || e.name === 'item' || e.position.distanceTo(me) > maxDist) continue;
    c[e.name ?? 'mob'] = (c[e.name ?? 'mob'] ?? 0) + 1;
  }
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, k]) => `${n}x${k}`).join(', ');
}

/** Returns { entity } or throws a SkillError explaining why not. */
function findTarget(ctx, spec, maxDist, args) {
  const bot = ctx.bot;
  const me = bot.entity.position;
  const s = norm(spec);
  const wantHostile = ['hostile', 'nearest', 'any', 'monster', 'mob', 'nearest_hostile', 'enemy', ''].includes(s);
  if (!wantHostile) {
    // player?
    const pname = Object.keys(bot.players).find((u) => u.toLowerCase() === String(spec).toLowerCase());
    if (pname) {
      const owners = (ctx.settings?.owners ?? []).map((o) => String(o).toLowerCase());
      const bots = (ctx.manager?.botUsernames?.() ?? []).map((o) => String(o).toLowerCase());
      if (owners.includes(pname.toLowerCase())) throw new SkillError(`${pname} is my owner: I will not attack them.`);
      if (bots.includes(pname.toLowerCase())) throw new SkillError(`${pname} is another AI bot (a teammate): I will not attack them.`);
      if (args.allowPlayer !== true) throw new SkillError(`${pname} is a player. I only attack players when allowPlayer:true is given explicitly (and never owners/teammates).`);
      const e = bot.players[pname].entity;
      if (!e) throw new SkillError(`${pname} is not close enough to attack.`);
      return e;
    }
  }
  const cands = Object.values(bot.entities).filter((e) => {
    if (e === bot.entity || !e.position || e.isValid === false || e.name === 'item') return false;
    if (e.position.distanceTo(me) > maxDist) return false;
    if (wantHostile) return isHostile(e, bot);
    if (e.type === 'player') return false;
    const n = (e.name ?? '').toLowerCase();
    return n === s || n === s.replace(/s$/, '') || (e.displayName ?? '').toLowerCase().replace(/\s+/g, '_') === s;
  });
  cands.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  const e = cands[0];
  if (!e) {
    const types = nearbyMobTypes(bot, maxDist);
    throw new SkillError(`No ${wantHostile ? 'hostile mob' : spec} found within ${maxDist} blocks.${types ? ` Mobs nearby: ${types}.` : ' No mobs nearby at all.'}`);
  }
  if (PROTECTED_MOBS.has(e.name) && args.force !== true) {
    throw new SkillError(`${e.name} is a protected mob (villager / golem / pet): pass force:true only if you are sure.`);
  }
  if (e.metadata?.some?.((m) => m && m.key === 'owner')) { /* tamed check is best effort; PROTECTED_MOBS covers wolves/cats */ }
  return e;
}

// Ranged attackers keep shooting from wherever they stand; flyers are out of melee reach most of the time.
const RANGED = new Set(['skeleton', 'stray', 'bogged', 'blaze', 'ghast', 'pillager', 'witch', 'breeze']);
export const RANGED_MOBS = RANGED;
const FLYING = new Set(['ghast', 'blaze', 'breeze']);
const NEVER_FIGHT = new Set(['warden', 'ravager', 'elder_guardian', 'wither', 'ender_dragon']);

function hostilesNear(bot, radius) {
  const me = bot.entity.position;
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.position && e.isValid !== false && isHostile(e, bot) && e.position.distanceTo(me) <= radius);
}

/**
 * Self-defence retreat rule: is a melee fight against `attacker` reasonable right now? Deliberately simple and
 * conservative. -> { fight: true } | { fight: false, reason }
 */
export function fightOdds(bot, attacker) {
  const hp = bot.health ?? 20;
  const me = bot.entity.position;
  const near = hostilesNear(bot, 10);
  const armed = bot.inventory.items().some((i) => WEAPONS.includes(i.name));
  if (attacker && NEVER_FIGHT.has(attacker.name)) return { fight: false, reason: `a ${attacker.name} is far too strong to fight` };
  if (hp <= 8) return { fight: false, reason: `health is low (${Math.round(hp)}/20)` };
  if (near.length >= 3) {
    const kinds = {};
    for (const e of near) kinds[e.name] = (kinds[e.name] ?? 0) + 1;
    return { fight: false, reason: `outnumbered by ${near.length} hostiles (${Object.entries(kinds).map(([n, c]) => `${c} ${n}`).join(', ')})` };
  }
  if (near.length >= 2 && !armed && hp < 14) return { fight: false, reason: `${near.length} hostiles and no weapon` };
  if (attacker?.position && RANGED.has(attacker.name)) {
    const dy = attacker.position.y - me.y;
    if (Math.abs(dy) > 3 || (FLYING.has(attacker.name) && attacker.position.distanceTo(me) > 5)) return { fight: false, reason: `the ${attacker.name} is shooting from out of reach (${Math.round(dy)} blocks ${dy > 0 ? 'above' : 'below'})` };
  }
  return { fight: true };
}

/** Blocks of walkable straight line (feet and head clear, something to stand on) from the bot at angle `a`, up to max. */
function openRun(bot, a, max) {
  const p = bot.entity.position;
  for (let i = 1; i <= max; i++) {
    const x = Math.floor(p.x + Math.cos(a) * i), z = Math.floor(p.z + Math.sin(a) * i), y = Math.floor(p.y);
    const feet = bot.blockAt(new Vec3(x, y, z)), head = bot.blockAt(new Vec3(x, y + 1, z));
    const step = bot.blockAt(new Vec3(x, y + 2, z));
    const clear = (b) => b && b.boundingBox === 'empty' && !/lava/.test(b.name);
    // walkable here, or a one-block step up
    if (!(clear(feet) && clear(head)) && !(feet?.boundingBox === 'block' && clear(head) && clear(step))) return i - 1;
  }
  return max;
}

/**
 * Run away from the hostiles near the bot. Shared by the flee skill and the self-defence reflex. Mobs chase, so
 * it runs in legs: after each leg it looks again and keeps going (up to 4 legs, about 2x `dist` in total) while a
 * hostile is still within 10 blocks and the way ahead is open. Returns a summary.
 */
export async function fleeFrom(ctx, dist = 20) {
  const bot = ctx.bot;
  const start = bot.entity.position.clone();
  if (!hostilesNear(bot, 32).length) return 'No hostile mobs nearby; nothing to flee from.';
  let lastErr;
  let legs = 0;
  let travelled = 0;
  while (legs < 4 && travelled < dist * 2 && timeLeft(ctx) > 2500) {
    checkAbort(ctx);
    const me = bot.entity.position.clone();
    const hostiles = hostilesNear(bot, 32);
    if (!hostiles.length || (legs > 0 && !hostilesNear(bot, 10).length)) break;
    legs++;
    let dx = 0, dz = 0;
    for (const h of hostiles) {
      const d = Math.max(1, h.position.distanceTo(me));
      dx += (me.x - h.position.x) / d / d;
      dz += (me.z - h.position.z) / d / d;
    }
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    const base = Math.atan2(dz, dx);
    const leg = legs === 1 ? dist : Math.max(8, Math.round(dist / 2));
    let moved = false;
    // Prefer directions with open ground ahead (a wall right in front means a stalled leg while the mobs catch up).
    const rots = [0, 0.7, -0.7, 1.4, -1.4, 2.1, -2.1];
    const open = rots.map((r) => openRun(bot, base + r, 6));
    // a later leg only runs on in a direction that is still roughly away (+-0.7 rad) and open: turning along a wall
    // or back towards the mobs just lets them catch up
    if (legs > 1 && !open.slice(0, 3).some((n) => n >= 4)) break;
    const order = rots.map((r, i) => i).sort((i, j) => (open[j] >= 4) - (open[i] >= 4) || i - j).map((i) => rots[i]);
    for (const rot of order) {
      checkAbort(ctx);
      if (timeLeft(ctx) < 2000) break;
      const a = base + rot;
      const tx = me.x + Math.cos(a) * leg, tz = me.z + Math.sin(a) * leg;
      // after a failed direction, try the others quickly: a mob is probably hitting us meanwhile
      const legMs = rot === 0 ? 20000 : 5000;
      // A leg aimed at a wall or into a dead end leaves the bot standing at the end of a partial path while the
      // mobs catch up: give up on a leg as soon as the bot stops moving (1.5 s) and look again.
      const legAc = new AbortController();
      const onParent = () => legAc.abort(ctx.signal.reason);
      ctx.signal?.addEventListener('abort', onParent, { once: true });
      let lastP = bot.entity.position.clone(), lastMoveAt = Date.now() + 1000; // + path planning time
      // a slow A* search (thinkTimeout is 10 s) is not a stall: hold the clock until the first path arrives
      let planned = false;
      const onPath = () => { if (!planned) { planned = true; lastMoveAt = Date.now(); } };
      bot.once('path_update', onPath);
      const watch = setInterval(() => {
        const p = bot.entity?.position;
        if (!p) return;
        if (p.distanceTo(lastP) > 1) { lastP = p.clone(); lastMoveAt = Date.now(); } else if ((planned || Date.now() - lastMoveAt > 6000) && Date.now() - lastMoveAt > 1500) legAc.abort(new Error('stalled'));
      }, 250);
      try {
        bot.setControlState('sprint', true);
        await moveTo(Object.create(ctx, { signal: { value: legAc.signal } }), new goals.GoalNearXZ(tx, tz, 3), { label: 'safe spot', timeoutMs: Math.min(legMs, Math.max(2000, timeLeft(ctx) - 1500)) });
        moved = true;
        break;
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        if (err.message === 'Aborted') err = new SkillError('the way is blocked (stopped moving)');
        lastErr = err;
        if (bot.entity.position.distanceTo(me) >= 4) { moved = true; break; } // got some distance: look again
      } finally {
        clearInterval(watch);
        bot.removeListener('path_update', onPath);
        ctx.signal?.removeEventListener('abort', onParent);
        bot.setControlState('sprint', false);
      }
    }
    travelled += bot.entity.position.distanceTo(me);
    if (!moved) break;
  }
  const moved = Math.round(bot.entity.position.distanceTo(start));
  const still = hostilesNear(bot, 12);
  if (moved < 4 && lastErr) {
    const close = hostilesNear(bot, 4).length;
    throw new SkillError(close
      ? `Cornered: could not get away (${close} hostile(s) within 4 blocks; ${lastErr.message}). Fight back (attack hostile), or pillar up / build_shelter.`
      : `Could not flee: ${lastErr.message}`);
  }
  return `Ran ${Math.round(travelled)} blocks (${moved} from where I started), now at ${fmtPos(bot.entity.position)}. ${still.length ? `${still.length} hostile(s) still within 12 blocks (${still.slice(0, 3).map((e) => e.name).join(', ')}); consider build_shelter or fighting.` : 'No hostiles within 12 blocks now.'}`;
}

export const combatSkills = [
  {
    name: 'attack',
    description: 'Fight a target until dead, lost, health <= 6 or timeout, then pick up its drops. target: mob type ("zombie", "cow"), or "hostile"/"nearest" for the closest hostile (neutral mobs are never auto-targeted). Equips your best weapon. Players only with allowPlayer:true (never owners or teammate bots); villagers/golems/pets need force:true.',
    params: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'mob type, player name, or "hostile" (default)' },
        maxDistance: { type: 'number', minimum: 3, maximum: 64, description: 'default 24' },
        timeoutSeconds: { type: 'number', minimum: 3, maximum: 120, description: 'default 30' },
        allowPlayer: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const bot = ctx.bot;
      if (!bot.pvp) throw new SkillError('PVP plugin is not loaded.');
      const maxDist = numArg(args.maxDistance, 24);
      const target = findTarget(ctx, args.target, maxDist, args);
      const tname = target.type === 'player' ? target.username : target.name ?? 'mob';
      const odds0 = fightOdds(bot, target);
      if (!odds0.fight && /out of reach|too strong/.test(odds0.reason)) throw new SkillError(`Not fighting: ${odds0.reason}. Use flee, or get out of its line of fire.`);
      const timeout = Math.max(3000, Math.min(Math.min(120, numArg(args.timeoutSeconds, 30)) * 1000, timeLeft(ctx) - 6000));
      // a self-defence reflex may already be fighting something else: stop it synchronously first
      try { bot.pvp.forceStop?.(); } catch { /* ignore */ }
      haltPathfinder(bot);
      const weapon = await equipBestWeapon(ctx);
      bot.pvp.movements = getMovements(ctx);
      const hp0 = bot.health;
      const t0 = Date.now();
      let dead = false;
      let started = false;
      let lastPos = target.position.clone();
      const onDead = (e) => { if (e === target) dead = true; };
      bot.on('entityDead', onDead);
      bot.on('entityGone', onDead);
      let reason = 'timeout';
      let oddsTick = 0;
      let retreatWhy = '';
      try {
        bot.pvp.attack(target).catch(() => {});
        for (;;) {
          await sleep(ctx, 250);
          if (target.position) lastPos = target.position.clone();
          if (bot.pvp.target === target) started = true;
          if (dead || target.isValid === false) { reason = 'dead'; break; }
          if (bot.health < hp0 && (bot.health <= 12 || ++oddsTick % 4 === 0)) {
            // Losing health and the fight is bad (outnumbered, low health, out of reach, too strong): retreat
            // while there is still health left to get away with.
            const odds = fightOdds(bot, target);
            if (!odds.fight && (bot.health <= 12 || /out of reach|too strong/.test(odds.reason))) {
              reason = 'retreat';
              retreatWhy = /health is low/.test(odds.reason) ? odds.reason : `health is low (${Math.round(bot.health)}/20) and ${odds.reason}`;
              break;
            }
          }
          if (bot.health <= 6 && bot.health < hp0) { reason = 'low-health'; break; }
          if (started && !bot.pvp.target) { reason = 'lost'; break; }
          if (!started && Date.now() - t0 > 3000) { reason = 'notstarted'; break; }
          if (Date.now() - t0 > timeout) break;
        }
      } catch (err) {
        if (err.message === 'Aborted') throw new SkillError(`Aborted while fighting ${tname} (HP ${Math.round(hp0)} -> ${Math.round(bot.health)}${dead ? ', target already dead' : ''}).`);
        throw err;
      } finally {
        bot.removeListener('entityDead', onDead);
        bot.removeListener('entityGone', onDead);
        try { bot.pvp.forceStop?.(); } catch { /* ignore */ }
        haltPathfinder(bot);
        bot.clearControlStates();
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      const hp = `HP ${Math.round(hp0)} -> ${Math.round(bot.health)}`;
      if (reason === 'dead') {
        let drops = '';
        try {
          const got = await collectDrops(ctx, lastPos, { radius: 7, maxMs: 6000 });
          drops = Object.keys(got).length ? ` Picked up ${formatCounts(got, 6)}.` : ' No drops picked up.';
        } catch (e) { if (e.message === 'Aborted') throw e; }
        return `Killed ${tname} in ${secs}s using ${weapon ?? 'bare hands'}. ${hp}.${drops}`;
      }
      if (reason === 'retreat') throw new SkillError(`Stopped fighting ${tname}: ${retreatWhy} (${hp}). Retreat now: flee, then eat or build_shelter.`);
      if (reason === 'low-health') throw new SkillError(`Stopped fighting ${tname} because health is low (${Math.round(bot.health)}). Use flee, eat, or build_shelter.`);
      if (reason === 'notstarted') throw new SkillError(`Could not engage ${tname} (pvp did not start; it may be unreachable).`);
      if (reason === 'lost') return `Lost ${tname} (out of range or escaped) after ${secs}s. ${hp}.`;
      return `Timed out after ${secs}s; ${tname} is still alive${target.position ? ' at ' + fmtPos(target.position) : ''}. ${hp}.`;
    },
  },
  {
    name: 'flee',
    description: 'Run away from the nearest hostile mobs, `distance` blocks (default 20). Use when health is low or outnumbered. Follow up with build_shelter, eat or sleep.',
    params: {
      type: 'object',
      properties: { distance: { type: 'integer', minimum: 5, maximum: 80 } },
      additionalProperties: false,
    },
    async run(ctx, args) {
      return fleeFrom(ctx, intArg(args.distance, 20, 5, 80));
    },
  },
];
