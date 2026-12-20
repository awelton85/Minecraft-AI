// Movement skills.
import {
  SkillError, goals, Vec3, moveTo, goNear, checkAbort, sleep, fmtPos, vecFrom, numArg, intArg, findPlayerEntity,
  playerExists, stopEverything, isSolid, isAir, isLiquid, blockAtSafe, feetPos, towerUp, inHole, digBlock, findPlaceableJunk, getMovements,
  timeLeft, outOfTime, budgetMs, scanBlocks, surfaceCells, haltPathfinder, isBasePlace, resolveBlock, blockIdsFor, normName, goalForBlock,
} from './util.js';

const visited = new WeakMap(); // bot -> Set of 32x32 cells already explored

const DIRS = {
  north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0],
  northeast: [1, -1], northwest: [-1, -1], southeast: [1, 1], southwest: [-1, 1],
  n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [1, -1], nw: [-1, -1], se: [1, 1], sw: [-1, 1],
};

const cellOf = (x, z) => `${Math.floor(x / 32)},${Math.floor(z / 32)}`;

export const movementSkills = [
  {
    name: 'go_to',
    description: 'Walk (pathfind) to x,(y),z OR to a `target`: a player name, a saved place name, or "nearest <mob or block>" (e.g. "nearest cow", "nearest crafting_table"). Digs/places blocks when needed (never breaks doors/builds). `range`: stop within N blocks. Without y the final height is wherever the path ends. Long trips may stop early with progress: call again.',
    params: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'player, saved place, or "nearest <type>"; use instead of x/z' },
        x: { type: 'number' }, y: { type: 'number', description: 'optional height' }, z: { type: 'number' },
        range: { type: 'number', minimum: 0, description: 'stop within N blocks (default 1; 3 for players)' },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      let a = args;
      const target = typeof args.target === 'string' ? args.target.trim() : '';
      if (target && numArg(args.x) === undefined) {
        // small models like to put coordinates in `target`
        const m = target.match(/^[([]?\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)(?:[\s,]+(-?\d+(?:\.\d+)?))?\s*[)\]]?$/);
        if (!m) return goToTarget(ctx, target, args.range);
        a = m[3] !== undefined ? { x: +m[1], y: +m[2], z: +m[3], range: args.range } : { x: +m[1], z: +m[2], range: args.range };
      }
      return goToCoords(ctx, a);
    },
  },
  {
    name: 'follow_player',
    description: 'Keep following a player (staying ~`distance` blocks away) until interrupted or `seconds` elapse (default 60, max 600). Good for "follow me". Ends early if the player leaves or gets lost for 10s.',
    interruptible: true,
    params: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        distance: { type: 'number', minimum: 1, description: 'default 3' },
        seconds: { type: 'number', minimum: 1, maximum: 600, description: 'default 60' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const bot = ctx.bot;
      const dist = numArg(args.distance, 3);
      const wanted = Math.min(600, numArg(args.seconds, 60));
      const seconds = Math.max(1, Math.min(wanted, (timeLeft(ctx) - 2000) / 1000));
      let e = findPlayerEntity(bot, args.name);
      if (!e) throw new SkillError(`I can't see ${args.name} nearby${playerExists(bot, args.name) ? ' (online but far away; ask for coordinates and use go_to)' : ' (not online)'}.`);
      bot.pathfinder.setMovements(getMovements(ctx));
      let followed = e;
      bot.pathfinder.setGoal(new goals.GoalFollow(followed, dist), true);
      const end = Date.now() + seconds * 1000;
      let lostSince = 0;
      const start = bot.entity.position.clone();
      const progress = () => `now at ${fmtPos(bot.entity.position)} (moved ${Math.round(bot.entity.position.distanceTo(start))} blocks)`;
      try {
        while (Date.now() < end) {
          await sleep(ctx, 500);
          e = findPlayerEntity(bot, args.name); // the entity object is replaced on respawn / teleport / re-entering view
          if (!e) {
            lostSince ||= Date.now();
            if (Date.now() - lostSince > 10000) return `Lost sight of ${args.name}; stopped following, ${progress()}.`;
            continue;
          }
          lostSince = 0;
          if (e !== followed || !bot.pathfinder.goal) {
            followed = e;
            bot.pathfinder.setMovements(getMovements(ctx));
            bot.pathfinder.setGoal(new goals.GoalFollow(followed, dist), true);
          }
        }
      } catch (err) {
        if (err.message === 'Aborted') throw new SkillError(`Aborted; stopped following ${args.name}, ${progress()}.`);
        throw err;
      } finally {
        haltPathfinder(bot);
        bot.clearControlStates();
      }
      return `Followed ${args.name} for ${Math.round(seconds)}s; ${progress()}.${seconds < wanted ? ' (cut short by the action time limit; call again to keep following)' : ''}`;
    },
  },
  {
    name: 'explore',
    description: 'Walk to an unexplored area to discover new terrain/resources. Optional `direction` (north/south/east/west/northeast/...; default: automatic, prefers unvisited areas) and `distance` in blocks (default 40, max 200). Reports where it ended up and what is nearby.',
    interruptible: true,
    params: {
      type: 'object',
      properties: {
        direction: { type: 'string', description: 'north|south|east|west|northeast|northwest|southeast|southwest|random' },
        distance: { type: 'integer', minimum: 8, maximum: 200 },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const bot = ctx.bot;
      const total = intArg(args.distance, 40, 8, 200);
      let seen = visited.get(bot);
      if (!seen) visited.set(bot, (seen = new Set()));
      const start = bot.entity.position.clone();
      seen.add(cellOf(start.x, start.z));
      let dirKey = String(args.direction ?? '').toLowerCase().replace(/[\s_-]/g, '');
      let vec;
      if (DIRS[dirKey]) vec = DIRS[dirKey];
      else {
        // pick the direction whose target cell is unvisited, with some randomness
        const opts = Object.values({ n: DIRS.north, e: DIRS.east, s: DIRS.south, w: DIRS.west, ne: DIRS.ne, nw: DIRS.nw, se: DIRS.se, sw: DIRS.sw });
        const scored = opts.map((v) => {
          const n = Math.hypot(v[0], v[1]);
          const tx = start.x + (v[0] / n) * total, tz = start.z + (v[1] / n) * total;
          return { v, score: (seen.has(cellOf(tx, tz)) ? 0 : 1) + Math.random() * 0.9 };
        }).sort((a, b) => b.score - a.score);
        vec = scored[0].v;
      }
      let dx = vec[0], dz = vec[1];
      const n0 = Math.hypot(dx, dz);
      dx /= n0; dz /= n0;
      let moved = 0;
      let fails = 0;
      let rot = 0;
      while (moved < total - 4 && fails < 4 && !outOfTime(ctx, 3000)) {
        checkAbort(ctx);
        const step = Math.min(32, total - moved);
        const cur = bot.entity.position;
        const a = Math.atan2(dz, dx) + rot;
        const tx = cur.x + Math.cos(a) * step, tz = cur.z + Math.sin(a) * step;
        try {
          await moveTo(ctx, new goals.GoalNearXZ(tx, tz, 4), { label: `exploration point ${Math.round(tx)}, ${Math.round(tz)}`, timeoutMs: Math.min(40000, budgetMs(ctx, 40000)) });
          seen.add(cellOf(bot.entity.position.x, bot.entity.position.z));
          moved = Math.hypot(bot.entity.position.x - start.x, bot.entity.position.z - start.z);
          rot = 0;
        } catch (err) {
          if (err.message === 'Aborted') throw new SkillError(`Aborted while exploring; now at ${fmtPos(bot.entity.position)} (${Math.round(Math.hypot(bot.entity.position.x - start.x, bot.entity.position.z - start.z))} blocks from the start).`);
          fails++;
          rot = (fails % 2 ? 1 : -1) * (Math.PI / 4) * Math.ceil(fails / 2);
        }
      }
      const end = bot.entity.position;
      const dist = Math.round(Math.hypot(end.x - start.x, end.z - start.z));
      if (dist < 8) throw new SkillError(`Could not make progress exploring (moved ${dist} blocks, now at ${fmtPos(end)}). The area may be enclosed or water/cliffs block the way; try another direction.`);
      let biome = '';
      try { biome = blockAtSafe(bot, feetPos(bot))?.biome?.name ?? ''; } catch { /* ignore */ }
      return `Explored ${dist} blocks, now at ${fmtPos(end)}${biome ? ` (biome ${biome})` : ''}. Use look_around to see what is nearby.`;
    },
  },
  {
    name: 'save_place',
    description: 'Remember the current position (or given x,y,z) under a name such as "home" or "iron mine" so you can return later with go_to (target: name). base:true (or "base"/"home" in the name/note) protects its floor from digging. Overwrites a place with the same name.',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string' }, note: { type: 'string', description: 'optional short note' },
        x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, base: { type: 'boolean' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      if (!args.name?.trim()) throw new SkillError('A place name is required.');
      const p = args.x !== undefined && args.z !== undefined ? { x: Math.floor(args.x), y: Math.floor(args.y ?? ctx.bot.entity.position.y), z: Math.floor(args.z) } : ctx.bot.entity.position.floored();
      const dimension = (ctx.bot.game?.dimension ?? 'overworld').replace('minecraft:', '');
      const place = { x: p.x, y: p.y, z: p.z, dimension, note: args.note ?? '' };
      if (typeof args.base === 'boolean') place.base = args.base;
      ctx.memory.setPlace(args.name.trim(), place);
      const prot = isBasePlace({ name: args.name, ...place });
      return `Saved place "${args.name.trim()}" at ${p.x}, ${p.y}, ${p.z} (${dimension})${prot ? '; marked as a base: its floor will not be dug through' : ''}.`;
    },
  },
  {
    name: 'list_places',
    description: 'List all saved places (name, coordinates, dimension, note).',
    params: { type: 'object', properties: {}, additionalProperties: false },
    async run(ctx) {
      const list = ctx.memory.listPlaces();
      if (!list.length) return 'No saved places yet. Use save_place.';
      const me = ctx.bot.entity.position;
      return list.map((p) => `${p.name}: ${p.x}, ${p.y}, ${p.z} (${p.dimension ?? '?'}, ${Math.round(Math.hypot(p.x - me.x, p.z - me.z))}m away)${isBasePlace(p) ? ' [base]' : ''}${p.note ? ' - ' + p.note : ''}`).join('\n');
    },
  },
  {
    name: 'come_up_to_surface',
    description: 'Escape from a hole, deep water or a cave: swim up / tower up / dig out toward open sky and stand on the surface. Use when trapped, drowning, or lost underground.',
    params: { type: 'object', properties: {}, additionalProperties: false },
    async run(ctx) {
      const bot = ctx.bot;
      const openAbove = (p) => {
        for (let dy = 1; dy <= 30; dy++) {
          const b = blockAtSafe(bot, p.offset(0, dy, 0));
          if (isSolid(b) && !/leaves/.test(b.name)) return false;
        }
        return true;
      };
      const sky = (b) => b && ((typeof b.skyLight === 'number' && b.skyLight >= 12) || openAbove(b.position));
      const standable = (p) => {
        const below = blockAtSafe(bot, p.offset(0, -1, 0));
        const here = blockAtSafe(bot, p);
        const up = blockAtSafe(bot, p.offset(0, 1, 0));
        return isSolid(below) && !isLiquid(below) && isAir(here) && isAir(up) && sky(here) && !inHole(bot, p);
      };
      const atSurface = () => !inHole(bot) && (standable(feetPos(bot)) || (sky(blockAtSafe(bot, feetPos(bot))) && !isLiquid(blockAtSafe(bot, feetPos(bot))) && isSolid(blockAtSafe(bot, feetPos(bot).offset(0, -1, 0)))));
      if (atSurface()) return `Already on the surface at ${fmtPos(bot.entity.position)}.`;
      const startY = bot.entity.position.y;
      const air = new Set(['air', 'cave_air']);
      const ids = Object.values(bot.registry.blocksByName).filter((b) => air.has(b.name)).map((b) => b.id);
      const tried = [];
      for (let round = 0; round < 3; round++) {
        checkAbort(ctx);
        if (outOfTime(ctx, 3000)) throw new SkillError(`Still underground at ${fmtPos(bot.entity.position)} (y=${Math.round(bot.entity.position.y)}) when time ran out; call come_up_to_surface again.`);
        const cands = surfaceCells(bot, { radius: 32, max: 200 }).filter((p) => standable(p)).slice(0, 40)
          .filter((p) => !tried.some((t) => t.equals(p)));
        if (cands.length) {
          const c = cands[0];
          tried.push(c);
          try {
            await moveTo(ctx, new goals.GoalBlock(c.x, c.y, c.z), { label: 'the surface', timeoutMs: budgetMs(ctx, 60000, 3000) });
            return `Back on the surface at ${fmtPos(bot.entity.position)} (was y=${Math.round(startY)}).`;
          } catch (err) {
            if (err.message === 'Aborted') throw err;
            ctx.log?.(`surface path failed: ${err.message}`);
          }
        }
        // no reachable surface spot: climb/dig upward
        const water = isLiquid(blockAtSafe(bot, feetPos(bot)));
        if (water) {
          bot.setControlState('jump', true);
          await sleep(ctx, 1500);
          bot.setControlState('jump', false);
        }
        const target = Math.floor(startY) + 12 * (round + 1);
        try {
          await moveTo(ctx, new goals.GoalY(target), { label: `height y=${target}`, timeoutMs: budgetMs(ctx, 45000, 3000) });
        } catch (err) {
          if (err.message === 'Aborted') throw err;
          // last resort: pillar up manually
          const n = await towerUp(ctx, 6).catch(() => 0);
          if (!n && !findPlaceableJunk(bot) && round === 2) {
            throw new SkillError(`Could not get to the surface from ${fmtPos(bot.entity.position)}: no path and no blocks to build with. Try digging upward with dig_block_at or collect cobblestone/dirt first.`);
          }
        }
        if (atSurface()) return `Back on the surface at ${fmtPos(bot.entity.position)} (was y=${Math.round(startY)}).`;
      }
      throw new SkillError(`Could not reach the surface; now at ${fmtPos(bot.entity.position)}. Try explore, or dig upward with dig_block_at.`);
    },
  },
];

// ---------------------------------------------------------------- go_to helpers

/** moveTo with the progress-aware reporting go_to always had (timeouts on long trips are progress, not failure). */
async function travel(ctx, goal, label, toGo) {
  const bot = ctx.bot;
  const start = bot.entity.position.clone();
  try {
    await moveTo(ctx, goal, { label });
  } catch (err) {
    const moved = Math.round(bot.entity.position.distanceTo(start));
    if (err.message === 'Aborted' && moved >= 2) throw new SkillError(`Aborted after moving ${moved} blocks; now at ${fmtPos(bot.entity.position)}, ${toGo()} blocks from ${label}.`);
    if (err.code === 'timeout' && moved >= 3) return { partial: `Moved ${moved} blocks toward ${label}; now at ${fmtPos(bot.entity.position)}, ${toGo()} blocks to go. Call go_to again to continue.` };
    throw err;
  }
  return {};
}

async function goToCoords(ctx, args) {
  const bot = ctx.bot;
  const x = numArg(args.x), z = numArg(args.z);
  const range = numArg(args.range, 1);
  if (x === undefined || z === undefined) throw new SkillError('Give x and z (and optionally y), or a target (player, saved place, or "nearest <type>").');
  const hasY = args.y !== undefined && args.y !== null && args.y !== '';
  if (hasY) {
    const minY = bot.game?.minY ?? -64;
    const maxY = minY + (bot.game?.height ?? 384) - 1;
    const y = numArg(args.y);
    if (y === undefined || y < minY || y > maxY) {
      throw new SkillError(`y=${args.y} is outside the world (valid height ${minY} to ${maxY} in this dimension).`);
    }
  }
  let goal;
  if (!hasY) goal = new goals.GoalNearXZ(x, z, Math.max(range, 1));
  else if (range <= 0.5) goal = new goals.GoalBlock(Math.floor(x), Math.floor(numArg(args.y)), Math.floor(z));
  else goal = new goals.GoalNear(x, numArg(args.y), z, range);
  const tgt = new Vec3(x, hasY ? numArg(args.y) : bot.entity.position.y, z);
  const label = `${Math.round(x)}, ${hasY ? args.y : '~'}, ${Math.round(z)}`;
  const toGo = () => Math.round(!hasY ? Math.hypot(bot.entity.position.x - x, bot.entity.position.z - z) : bot.entity.position.distanceTo(tgt));
  const r = await travel(ctx, goal, label, toGo);
  if (r.partial) return r.partial;
  return `Arrived at ${fmtPos(bot.entity.position)}${!hasY ? ' (height not specified)' : ''}.`;
}

const SEARCH = 64;

/** Nearest loaded entity of a type (mob name, plural ok, or "player"), or undefined if the name is not an entity type. */
function nearestEntityOf(bot, kind) {
  const n = normName(kind);
  const reg = bot.registry.entitiesByName ?? {};
  const cand = [n, n.replace(/ies$/, 'y'), n.replace(/es$/, ''), n.replace(/s$/, '')].find((c) => reg[c] || c === 'player');
  if (!cand) return undefined;
  const me = bot.entity.position;
  let best = null;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || e.isValid === false) continue;
    if (cand === 'player' ? e.type !== 'player' : e.name !== cand) continue;
    const d = e.position.distanceTo(me);
    if (d <= SEARCH && (!best || d < best.d)) best = { e, d };
  }
  return { type: cand, entity: best?.e ?? null };
}

async function goToTarget(ctx, raw, rangeArg) {
  const bot = ctx.bot;
  const near = raw.match(/^(?:the\s+)?(?:nearest|closest)\s+(.+)$/i);
  const kind = near ? near[1].trim() : raw;
  const range = numArg(rangeArg);

  if (!near) {
    // 1. a player (or another bot) by name
    if (playerExists(bot, raw)) {
      const e = findPlayerEntity(bot, raw);
      if (!e) throw new SkillError(`${raw} is online but too far away for me to see. Ask them for their coordinates and use go_to with x/z.`);
      const name = e.username ?? raw;
      const r = await travel(ctx, new goals.GoalNear(e.position.x, e.position.y, e.position.z, range ?? 3), name,
        () => Math.round((findPlayerEntity(bot, raw) ?? e).position.distanceTo(bot.entity.position)));
      if (r.partial) return r.partial;
      const e2 = findPlayerEntity(bot, raw) ?? e;
      return `Now ${Math.round(e2.position.distanceTo(bot.entity.position))} blocks from ${name} at ${fmtPos(bot.entity.position)}.`;
    }
    // 2. a saved place
    const p = ctx.memory?.getPlace?.(raw);
    if (p) {
      const dim = (bot.game?.dimension ?? 'overworld').replace('minecraft:', '');
      if (p.dimension && p.dimension.replace('minecraft:', '') !== dim) throw new SkillError(`"${p.name ?? raw}" is in the ${p.dimension}, but I am in the ${dim}.`);
      const pos = new Vec3(p.x, p.y, p.z);
      const r = await travel(ctx, new goals.GoalNear(p.x, p.y, p.z, range ?? 2), p.name ?? raw, () => Math.round(bot.entity.position.distanceTo(pos)));
      if (r.partial) return r.partial;
      return `Arrived at ${p.name ?? raw} (${fmtPos(bot.entity.position)}).`;
    }
  }
  // 3. the nearest mob/animal/player of a type
  const ent = nearestEntityOf(bot, kind);
  if (ent) {
    if (!ent.entity) throw new SkillError(`No ${ent.type} within ${SEARCH} blocks that I can see.`);
    const e = ent.entity;
    const r = await travel(ctx, new goals.GoalNear(e.position.x, e.position.y, e.position.z, range ?? 2), `the nearest ${ent.type}`,
      () => Math.round(e.position.distanceTo(bot.entity.position)));
    if (r.partial) return r.partial;
    return `Reached the ${ent.type}${e.username ? ' ' + e.username : ''}: now ${Math.round(e.position.distanceTo(bot.entity.position))} blocks from it at ${fmtPos(bot.entity.position)}.`;
  }
  // 4. the nearest block of a type
  let res = null;
  try { res = resolveBlock(ctx, kind); } catch (err) {
    if (near) throw err;
    const places = ctx.memory?.listPlaces?.().map((x) => x.name) ?? [];
    const players = Object.keys(bot.players ?? {}).filter((n) => n !== bot.username);
    throw new SkillError(`"${raw}" is not an online player, a saved place, a mob type or a block type.${places.length ? ' Saved places: ' + places.slice(0, 12).join(', ') + '.' : ''}${players.length ? ' Players online: ' + players.slice(0, 8).join(', ') + '.' : ''}`);
  }
  const ids = new Set(blockIdsFor(ctx, res.names));
  const me = bot.entity.position;
  const pos = scanBlocks(bot, ids, { maxDistance: SEARCH, count: 4 })
    .filter((v) => !(Math.abs(v.x + 0.5 - me.x) < 0.8 && Math.abs(v.z + 0.5 - me.z) < 0.8 && v.y < me.y))[0]; // not the block under my feet
  const what = res.generic ? kind : res.names[0];
  if (!pos) throw new SkillError(`No ${what} within ${SEARCH} blocks. Try explore, or find_blocks with a bigger radius.`);
  const block = bot.blockAt(pos);
  const goal = range !== undefined ? new goals.GoalNear(pos.x, pos.y, pos.z, range) : goalForBlock(bot, pos, block);
  const r = await travel(ctx, goal, `${block?.name ?? what} at ${fmtPos(pos)}`, () => Math.round(bot.entity.position.distanceTo(pos)));
  if (r.partial) return r.partial;
  return `Reached ${block?.name ?? what} at ${fmtPos(pos)}; now at ${fmtPos(bot.entity.position)}.`;
}

/** Old tool names (conversations from before the merge, small models that remember them): not offered as tools. */
export const movementAliases = {
  go_to_player: (args) => ({ target: String(args.name ?? args.player ?? ''), range: args.distance ?? args.range ?? 3 }),
  go_to_place: (args) => ({ target: String(args.name ?? args.place ?? ''), range: args.range ?? 2 }),
};
