// Course definitions. Coordinates are relative to the course's region origin (see Attempt in lib.mjs):
// y=0 is the standing level of the default arena floor (floor blocks at y=-1).
//
// A course: { name, slot (fixed region index), id (short, used in bot usernames), group, size {x,y,z}, timeoutS, env,
//            keys (extra result fields to average in the summary), build(t), run(t) }
//   env: { difficulty: 'peaceful'|'easy'|'normal'|'hard', mobs: bool }  (time is always frozen at day, weather clear)
//   build(t): called after the region was cleared, with a spectator bot parked above it; t.sync() follows.
//   run(t): places bot(s), calls t.go() at the start line, runs skills, and calls t.succeed()/t.fail().
import { Vec3 } from 'vec3';
import { mc, sleep, mobsNear } from './lib.mjs';

const dist = (h, a) => h.pos().distanceTo(new Vec3(a.x + 0.5, a.y, a.z + 0.5));

/**
 * go_to the course-relative block `rel` the way a model would: call again while the skill reports partial
 * progress ("Call go_to again"), and (followHints) once use_block a closed door/trapdoor the error points at.
 */
async function goTo(t, h, rel, { range = 0, calls = 1, followHints = false, timeoutS } = {}) {
  const a = t.p(...rel);
  const recs = [];
  let hinted = 0;
  for (let i = 0; i < calls + hinted; i++) {
    const r = await h.call('go_to', { x: a.x + 0.5, y: a.y, z: a.z + 0.5, range }, { timeoutS });
    recs.push(r);
    if (r.ok && /^Arrived/.test(r.out)) break;
    if (r.ok && /Call go_to again/.test(r.out)) continue;
    const m = followHints && !r.ok && hinted < 2 && /closed \w+ at (-?\d+),? (-?\d+),? (-?\d+)/.exec(r.err);
    if (m) {
      hinted++;
      recs.push(await h.call('use_block', { x: +m[1], y: +m[2], z: +m[3] }));
      continue;
    }
    if (!r.ok) break;
  }
  return { recs, arrived: dist(h, a) <= Math.max(1.5, range + 1), d: dist(h, a), hints: hinted };
}

/** Block names in a course-relative box, as seen by the bot (to detect broken walls). */
function snapshot(t, a, b) {
  const out = new Map();
  for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++)
    for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++)
      for (let z = Math.min(a[2], b[2]); z <= Math.max(a[2], b[2]); z++) out.set(`${x},${y},${z}`, t.blockName(x, y, z));
  return out;
}
function changed(t, snap) {
  const diffs = [];
  for (const [k, name] of snap) {
    const now = t.blockName(...k.split(',').map(Number));
    if (now !== name) diffs.push(`${k}:${name}->${now}`);
  }
  return diffs;
}

const movementResult = (t, g, extra = {}) => {
  const h = t.h;
  if (g.arrived) t.succeed({ dist: +g.d.toFixed(1), calls: g.recs.length, ...extra });
  else t.fail(`ended ${g.d.toFixed(1)} blocks from goal: ${lastErr(g.recs)}`, { dist: +g.d.toFixed(1), calls: g.recs.length, ...extra });
  return h;
};
const lastErr = (recs) => { const r = recs.at(-1); return r ? (r.ok ? r.out : r.err).slice(0, 160) : 'no call'; };

// ====================================================================== movement
export const courses = [
  {
    name: 'step_ups', slot: 0, id: 'Step', group: 'movement', size: { x: 24, y: 16, z: 5 }, timeoutS: 120,
    about: '1-wide corridor between protected walls climbing 8 one-block steps (client/server hitbox rubber-band bug).',
    async build(t) {
      await t.tub();
      await t.fill([0, 0, 0], [23, 12, 1], 'stone_bricks');
      await t.fill([0, 0, 3], [23, 12, 4], 'stone_bricks');
      for (let k = 0; k < 8; k++) await t.fill([4 + 2 * k, k, 2], [23, k, 2], 'stone_bricks');
    },
    async run(t) {
      await t.place(t.h, [1, 0, 2], { yaw: -90 });
      t.go();
      const g = await goTo(t, t.h, [21, 8, 2], { calls: 2 });
      movementResult(t, g, { forcedMoves: t.h.m.forcedMoves });
    },
  },
  {
    name: 'shaft_escape', slot: 1, id: 'Shaft', group: 'movement', size: { x: 9, y: 14, z: 9 }, timeoutS: 150,
    about: 'Bottom of a 6-deep 1x1 shaft in dirt with an EMPTY inventory: must dig a way out (no blocks to tower).',
    async build(t) {
      await t.tub();
      await t.fill([0, 0, 0], [8, 5, 8], 'dirt');
      await t.fill([4, 0, 4], [4, 5, 4], 'air');
    },
    async run(t) {
      await t.place(t.h, [4, 0, 4]);
      t.go();
      const g = await goTo(t, t.h, [1, 6, 4], { calls: 2 });
      movementResult(t, g);
    },
  },
  {
    name: 'parkour', slot: 2, id: 'Park', group: 'movement', size: { x: 24, y: 12, z: 5 }, timeoutS: 90,
    about: '1-wide raised walkway with gaps of 1, 2 and 3 blocks, no blocks in inventory. Falling = fail.',
    async build(t) {
      await t.tub();
      for (const [a, b] of [[0, 3], [5, 7], [10, 12], [16, 22]]) await t.fill([a, 3, 2], [b, 3, 2], 'stone_bricks');
    },
    async run(t) {
      await t.place(t.h, [1, 4, 2], { yaw: -90 });
      t.go();
      const g = await goTo(t, t.h, [21, 4, 2], { calls: 2 });
      const fell = t.h.m.minY < 3.5 + t.o.y;
      if (fell) t.fail(`fell off the walkway (min y ${(t.h.m.minY - t.o.y).toFixed(1)})`, { dist: +g.d.toFixed(1) });
      else movementResult(t, g);
    },
  },
  {
    name: 'door', keys: ['broken', 'hints'], slot: 3, id: 'Door', group: 'movement', size: { x: 13, y: 10, z: 9 }, timeoutS: 120,
    about: 'Start inside a closed cobblestone hut with a closed oak door; goal outside. Fail if any wall/door block is broken. One use_block on a door the go_to error points at is allowed (what a model would do).',
    async build(t) {
      await t.tub();
      await t.fill([2, 0, 1], [8, 3, 7], 'cobblestone');
      await t.fill([3, 0, 2], [7, 2, 6], 'air');
      await t.set([8, 0, 4], 'oak_door[facing=east,half=lower,open=false]');
      await t.set([8, 1, 4], 'oak_door[facing=east,half=upper,open=false]');
    },
    async run(t) {
      await t.place(t.h, [4, 0, 4], { yaw: -90 });
      const snap = snapshot(t, [2, 0, 1], [8, 3, 7]);
      t.go();
      const g = await goTo(t, t.h, [11, 0, 4], { calls: 2, followHints: true });
      const broken = changed(t, snap);
      if (broken.length) t.fail(`broke ${broken.length} wall/door blocks (${broken.slice(0, 3).join(' ')})`, { broken: broken.length, hints: g.hints });
      else movementResult(t, g, { hints: g.hints });
    },
  },
  ...['none', 'open', 'closed'].map((trap) => ({
    name: { none: 'ladder', open: 'ladder_trapdoor_open', closed: 'ladder_trapdoor_closed' }[trap],
    slot: { none: 4, open: 19, closed: 20 }[trap],
    keys: ['hints'],
    id: { none: 'Ladder', open: 'TrapOpen', closed: 'TrapShut' }[trap],
    group: 'movement', size: { x: 7, y: 14, z: 7 }, timeoutS: 100,
    about: {
      none: 'Climb an 8-high ladder in a protected 1x1 shaft, open at the top.',
      open: 'Same ladder shaft with an OPEN trapdoor (against the ladder wall) in the top block.',
      closed: 'Same ladder shaft with a CLOSED trapdoor in the top block (one use_block on the trapdoor the go_to error points at is allowed).',
    }[trap],
    async build(t) {
      await t.tub();
      await t.fill([0, 0, 0], [6, 7, 6], 'stone_bricks');
      await t.fill([3, 0, 3], [3, 7, 3], 'air');
      await t.fill([3, 0, 3], [3, trap === 'none' ? 7 : 6, 3], 'ladder[facing=south]');
      if (trap !== 'none') await t.set([3, 7, 3], `oak_trapdoor[facing=south,half=bottom,open=${trap === 'open'}]`);
    },
    async run(t) {
      await t.place(t.h, [3, 0, 3]);
      t.go();
      const g = await goTo(t, t.h, [5, 8, 3], { calls: 2, followHints: true });
      movementResult(t, g, { hints: g.hints });
    },
  })),
  {
    name: 'swim_pool', keys: ['minOxygen'], slot: 5, id: 'Swim', group: 'water', size: { x: 18, y: 10, z: 7 }, timeoutS: 90,
    about: 'Swim across an 11-long, 3-deep pool spanning the whole width and climb out onto a bank 1 block higher.',
    async build(t) {
      await t.tub();
      await t.fill([3, -3, 0], [13, -1, 6], 'water');
      await t.fill([14, 0, 0], [17, 0, 6], 'stone_bricks');
    },
    async run(t) {
      await t.place(t.h, [1, 0, 3], { yaw: -90 });
      t.go();
      const g = await goTo(t, t.h, [16, 1, 3], { calls: 2 });
      movementResult(t, g, { minOxygen: t.h.m.minOxygen });
    },
  },
  {
    name: 'underwater_exit', keys: ['minOxygen'], slot: 6, id: 'Under', group: 'water', size: { x: 9, y: 10, z: 9 }, timeoutS: 90,
    about: 'Start at the bottom of a 2x2 pit flooded 4 deep (head 3 blocks under water), empty inventory; get out onto dry land.',
    async build(t) {
      await t.tub();
      await t.fill([3, -4, 3], [4, -1, 4], 'water');
    },
    async run(t) {
      await t.place(t.h, [3, -4, 3]);
      t.go();
      const g = await goTo(t, t.h, [7, 0, 4], { calls: 2 });
      movementResult(t, g, { minOxygen: t.h.m.minOxygen });
    },
  },
  {
    name: 'gravel_tunnel', keys: ['gravelLeft', 'sandLeft'], slot: 7, id: 'Gravel', group: 'movement', size: { x: 16, y: 14, z: 5 }, timeoutS: 150,
    about: '1x2 tunnel in protected stone bricks blocked by a 10-high gravel column and a 7-high sand column that keep falling as they are dug (bare hands).',
    async build(t) {
      await t.tub();
      await t.fill([0, 0, 0], [15, 10, 4], 'stone_bricks');
      await t.fill([0, 0, 2], [15, 1, 2], 'air');
      await t.fill([6, 0, 2], [6, 9, 2], 'gravel');
      await t.fill([10, 0, 2], [10, 6, 2], 'sand');
    },
    async run(t) {
      await t.place(t.h, [1, 0, 2], { yaw: -90 });
      t.go();
      const g = await goTo(t, t.h, [14, 0, 2], { calls: 2 });
      const left = (x, top) => { let n = 0; for (let y = 0; y <= top; y++) if (/gravel|sand/.test(t.blockName(x, y, 2) ?? '')) n++; return n; };
      movementResult(t, g, { damage: t.h.m.damage, gravelLeft: left(6, 9), sandLeft: left(10, 6), x: +(t.h.pos().x - t.o.x).toFixed(1) });
    },
  },
  {
    name: 'lava_walk', slot: 8, id: 'Lava', group: 'hazard', size: { x: 20, y: 10, z: 9 }, timeoutS: 90,
    about: 'Goal is across a lava pool; the only way is a 2-wide walkway beside the lava with blocks forcing it to weave next to the edge. 16 dirt in inventory. Any tick in lava = fail.',
    async build(t) {
      await t.tub();
      await t.fill([4, -1, 0], [15, -1, 4], 'lava');
      await t.fill([0, 0, 7], [19, 2, 8], 'stone_bricks');
      for (const [x, z] of [[8, 5], [11, 6], [14, 5]]) await t.set([x, 0, z], 'stone_bricks');
    },
    async run(t) {
      await t.place(t.h, [1, 0, 2], { yaw: -90, items: [['dirt', 16]] });
      t.go();
      const g = await goTo(t, t.h, [18, 0, 2], { calls: 2 });
      const m = t.h.m;
      if (m.lavaTicks > 0 || m.deaths) t.fail(`touched lava (${m.lavaTicks} ticks), damage ${m.damage.toFixed(0)}`, { lavaTicks: m.lavaTicks });
      else movementResult(t, g, { lavaTicks: 0 });
    },
  },
  {
    name: 'long_go_to', keys: ['progressCalls', 'walked'], slot: 9, id: 'Long', group: 'movement', size: { x: 132, y: 20, z: 15 }, timeoutS: 420,
    about: '126 blocks over built terrain: hill, 2-wide trench, 6-wide pond, 2-high wall with a gap at one end, a small wood, a 6-high terraced hill, scattered rubble, bumps. Up to 4 go_to calls (the skill returns progress on long trips). 16 dirt.',
    async build(t) {
      await t.tub({ floor: 'grass_block', fillBelow: 'dirt' });
      await t.fill([10, 0, 0], [17, 0, 14], 'dirt');
      await t.fill([11, 1, 0], [16, 1, 14], 'dirt');
      await t.fill([12, 2, 0], [15, 2, 14], 'grass_block');
      await t.fill([22, -4, 0], [23, -1, 14], 'air');
      await t.fill([28, -2, 0], [33, -1, 14], 'water');
      await t.fill([40, 0, 0], [40, 1, 12], 'cobblestone');
      for (const [x, z] of [[50, 3], [53, 9], [57, 5], [59, 12], [46, 7]]) {
        await t.fill([x - 2, 3, z - 2], [x + 2, 4, z + 2], 'oak_leaves[persistent=true]');
        await t.fill([x - 1, 5, z - 1], [x + 1, 5, z + 1], 'oak_leaves[persistent=true]');
        await t.fill([x, 0, z], [x, 4, z], 'oak_log');
      }
      for (let k = 0; k < 6; k++) await t.fill([66 + k, 0, 0], [75, k, 14], 'stone');
      for (let k = 0; k < 5; k++) await t.fill([76 + k, 0, 0], [76 + k, 4 - k, 14], 'stone');
      const rubble = [[86, 2], [86, 9], [87, 5], [88, 12], [89, 1], [89, 7], [90, 4], [91, 10], [92, 6], [93, 2], [93, 13], [94, 8], [95, 5]];
      for (const [x, z] of rubble) await t.set([x, 0, z], 'cobblestone');
      for (const [x, z] of [[88, 6], [91, 3], [94, 11]]) await t.fill([x, 0, z], [x, 1, z], 'cobblestone');
      for (let x = 100; x <= 114; x += 2) await t.fill([x, 0, 0], [x, 0, 14], x % 4 ? 'dirt' : 'grass_block');
    },
    async run(t) {
      await t.place(t.h, [2, 0, 7], { yaw: -90, items: [['dirt', 16]] });
      t.go();
      const g = await goTo(t, t.h, [128, 0, 7], { calls: 4, range: 1 });
      movementResult(t, g, { progressCalls: g.recs.filter((r) => r.ok && /Call go_to again/.test(r.out)).length, walked: Math.round(t.h.m.walked) });
    },
  },
  {
    name: 'two_bots_pit', keys: ['walkedA', 'walkedB', 'msA', 'msB'], slot: 10, id: 'Pit', group: 'multi-bot', size: { x: 9, y: 10, z: 9 }, timeoutS: 120,
    about: 'Two bots told at the same moment to go_to the same block at the bottom of a 2x2 pit flooded 2 deep (Mindcraft\'s "endlessly make room" oscillation). Each go_to is time-boxed to 60 s; success = both arrive within 1.5 blocks without a stuck/timeout.',
    async build(t) {
      await t.tub();
      await t.fill([3, -2, 3], [4, -1, 4], 'water');
    },
    async run(t) {
      const hB = await t.newBot('b');
      await t.place(t.h, [0, 0, 0]);
      await t.place(hB, [8, 0, 8]);
      t.h.resetMetrics(); // A's metrics started before B joined
      t.go();
      const tgt = t.p(3, -2, 3);
      const runOne = (h) => h.call('go_to', { x: tgt.x + 0.5, y: tgt.y, z: tgt.z + 0.5, range: 0 }, { timeoutS: 60 });
      const [ra, rb] = await Promise.all([runOne(t.h), runOne(hB)]);
      await sleep(3000);
      const da = dist(t.h, tgt), db = dist(hB, tgt);
      const extra = { distA: +da.toFixed(1), distB: +db.toFixed(1), walkedA: Math.round(t.h.m.walked), walkedB: Math.round(hB.m.walked), msA: ra.ms, msB: rb.ms };
      if (ra.ok && rb.ok && da <= 1.5 && db <= 1.5) t.succeed(extra);
      else t.fail(`A: ${ra.ok ? 'ok' : ra.err.slice(0, 70)} / B: ${rb.ok ? 'ok' : rb.err.slice(0, 70)}`, extra);
    },
  },

  // ==================================================================== actions
  {
    name: 'craft_chain', keys: ['failures'], slot: 11, id: 'Craft', group: 'actions', size: { x: 9, y: 8, z: 9 }, timeoutS: 300,
    about: '5 cycles of: 3 oak logs -> craft planks, sticks, crafting table, wooden pickaxe (separate calls). Counts failed steps (window click pacing).',
    async build(t) { await t.tub(); },
    async run(t) {
      const h = t.h;
      await t.place(h, [4, 0, 4]);
      t.go();
      let failures = 0;
      const errs = [];
      for (let cycle = 0; cycle < 5; cycle++) {
        await t.fill([0, 0, 0], [8, 2, 8], 'air'); // remove crafting tables placed last cycle
        await mc(`clear ${h.username}`);
        await mc(`give ${h.username} oak_log 3`);
        const end = Date.now() + 5000;
        while (h.count(/_log$/) < 3 && Date.now() < end) await sleep(100);
        for (const [item, count] of [['planks', 12], ['stick', 4], ['crafting_table', 1], ['wooden_pickaxe', 1]]) {
          const r = await h.call('craft_item', { item, count });
          if (!r.ok) { failures++; errs.push(`c${cycle + 1} ${item}: ${r.err.slice(0, 80)}`); }
        }
        if (h.count('wooden_pickaxe') < 1) { failures++; errs.push(`c${cycle + 1}: no pickaxe in inventory`); }
      }
      if (!failures) t.succeed({ failures });
      else t.fail(`${failures} failed steps: ${errs[0]}`, { failures, errors: errs });
    },
  },
  {
    name: 'chest_round_trips', keys: ['failures'], slot: 12, id: 'Chest', group: 'actions', size: { x: 14, y: 8, z: 7 }, timeoutS: 420,
    about: '10 round trips: deposit everything (64 cobblestone, 32 oak_log, 16 dirt), walk 8 blocks away, come back and withdraw it all. Counts failed calls and count mismatches.',
    async build(t) {
      await t.tub();
      await t.set([3, 0, 3], 'chest[facing=east]');
    },
    async run(t) {
      const h = t.h;
      const items = [['cobblestone', 64], ['oak_log', 32], ['dirt', 16]];
      await t.place(h, [5, 0, 3], { items });
      t.go();
      const c = t.p(3, 0, 3);
      let failures = 0;
      const errs = [];
      const bad = (s) => { failures++; errs.push(s); };
      for (let trip = 0; trip < 10; trip++) {
        let r = await h.call('chest_deposit', { items: 'all', ...c });
        if (!r.ok) bad(`t${trip + 1} deposit: ${r.err.slice(0, 80)}`);
        if (h.bot.inventory.items().length) bad(`t${trip + 1} inventory not empty after deposit`);
        await goTo(t, h, [11, 0, 3], { range: 1 });
        for (const [item, n] of items) {
          r = await h.call('chest_withdraw', { item, count: n, ...c });
          if (!r.ok) bad(`t${trip + 1} withdraw ${item}: ${r.err.slice(0, 80)}`);
          else if (h.count(item) !== n) bad(`t${trip + 1} withdraw ${item}: have ${h.count(item)}/${n}`);
        }
        await goTo(t, h, [11, 0, 3], { range: 1 });
      }
      if (!failures) t.succeed({ failures });
      else t.fail(`${failures} failures: ${errs[0]}`, { failures, errors: errs.slice(0, 10) });
    },
  },
  {
    name: 'smelt', slot: 13, id: 'Smelt', group: 'actions', size: { x: 9, y: 8, z: 9 }, timeoutS: 200,
    about: 'Place a furnace from inventory, smelt 4 raw_iron with coal and collect 4 iron_ingot (furnace_collect if the first call returns early).',
    async build(t) { await t.tub(); },
    async run(t) {
      const h = t.h;
      await t.place(h, [4, 0, 4], { items: [['furnace', 1], ['raw_iron', 4], ['coal', 2]] });
      t.go();
      const r = await h.call('smelt_item', { input: 'raw_iron', count: 4, fuel: 'coal' });
      for (let i = 0; i < 3 && h.count('iron_ingot') < 4; i++) {
        await sleep(10000);
        await h.call('furnace_collect', {});
      }
      const n = h.count('iron_ingot');
      if (n >= 4) t.succeed({ ingots: n, collectCalls: h.calls.length - 1 });
      else t.fail(`${n}/4 iron_ingot (${r.ok ? r.out.slice(0, 80) : r.err.slice(0, 80)})`, { ingots: n });
    },
  },
  {
    name: 'collect_logs', keys: ['logs'], slot: 14, id: 'Logs', group: 'actions', size: { x: 16, y: 14, z: 16 }, timeoutS: 240,
    about: 'Collect 8 oak logs from a cluster of 5 placed trees (5-log trunks inside persistent leaves). Up to 3 collect_block calls.',
    async build(t) {
      await t.tub({ floor: 'grass_block', fillBelow: 'dirt' });
      for (const [x, z] of [[4, 4], [11, 5], [6, 11], [12, 12], [8, 8]]) {
        await t.fill([x - 2, 3, z - 2], [x + 2, 4, z + 2], 'oak_leaves[persistent=true]', 'replace air');
        await t.fill([x - 1, 5, z - 1], [x + 1, 5, z + 1], 'oak_leaves[persistent=true]', 'replace air');
        await t.fill([x, 0, z], [x, 4, z], 'oak_log');
      }
    },
    async run(t) {
      const h = t.h;
      await t.place(h, [2, 0, 8], { yaw: -90 });
      t.go();
      for (let i = 0; i < 3 && h.count('oak_log') < 8; i++) {
        const r = await h.call('collect_block', { block: 'oak_log', count: 8 - h.count('oak_log') });
        if (!r.ok && /Aborted/.test(r.err)) break;
      }
      const n = h.count('oak_log');
      if (n >= 8) t.succeed({ logs: n, calls: h.calls.length });
      else t.fail(`${n}/8 logs: ${lastErr(h.calls)}`, { logs: n, calls: h.calls.length });
    },
  },
  {
    name: 'build_wall', keys: ['missing', 'placeFails'], slot: 15, id: 'Build', group: 'actions', size: { x: 16, y: 10, z: 10 }, timeoutS: 200,
    about: 'build_shape a 10x3 cobblestone wall (30 blocks), then 5 single place_block calls. Counts blocks missing at the end and failed placements reported.',
    async build(t) { await t.tub(); },
    async run(t) {
      const h = t.h;
      await t.place(h, [7, 0, 4], { items: [['cobblestone', 40]] });
      t.go();
      const r = await h.call('build_shape', { shape: 'wall', block: 'cobblestone', from: t.p(3, 0, 6), to: t.p(12, 2, 6) });
      const singles = [[3, 0, 2], [5, 0, 2], [7, 0, 2], [9, 0, 2], [11, 0, 2]];
      let placeFails = 0;
      for (const s of singles) {
        const pr = await h.call('place_block', { block: 'cobblestone', ...t.p(...s) });
        if (!pr.ok) placeFails++;
      }
      await sleep(500);
      let missing = 0;
      for (let x = 3; x <= 12; x++) for (let y = 0; y <= 2; y++) if (t.blockName(x, y, 6) !== 'cobblestone') missing++;
      for (const s of singles) if (t.blockName(...s) !== 'cobblestone') missing++;
      const reported = /failed (\d+)|(\d+) failed/i.exec(r.out ?? r.err ?? '');
      const extra = { missing, placeFails, shapeReport: (r.out ?? r.err ?? '').slice(0, 120) };
      if (!missing && r.ok && !placeFails) t.succeed(extra);
      else t.fail(`${missing}/35 blocks missing, ${placeFails} place_block failures${reported ? '' : ''}`, extra);
    },
  },

  // ==================================================================== combat / survival
  {
    name: 'zombies', keys: ['zombiesLeft', 'minHealth', 'retreats'], slot: 16, id: 'Zomb', group: 'combat', size: { x: 15, y: 8, z: 15 }, timeoutS: 150, env: { difficulty: 'normal' },
    about: 'Roofed 15x15 arena, stone sword, 4 adult zombies summoned around the edges (normal difficulty: they may call reinforcements). Calls attack (hostile) until none are left (max 90 s); when attack stops on low health it calls flee then eat, as the skill advises. Success = all dead and the bot alive.',
    async build(t) { await t.tub({ roof: { y: 4 } }); },
    async run(t) {
      const h = t.h;
      await t.place(h, [3, 0, 3], { items: [['stone_sword', 1], ['bread', 4]] });
      for (const s of [[11, 0, 11], [11, 0, 3], [3, 0, 11], [7, 0, 12]]) await mc(`summon zombie ${t.P(...s)} {IsBaby:0b,PersistenceRequired:1b,CanPickUpLoot:0b}`);
      await sleep(1500);
      t.go();
      const centre = new Vec3(t.o.x + 7, t.o.y, t.o.z + 7);
      const alive = () => mobsNear(h.bot, 'zombie', centre, 14).length;
      const end = Date.now() + 90000;
      while (alive() && Date.now() < end && !h.m.deaths) {
        const r = await h.call('attack', { target: 'hostile', timeoutSeconds: 30 });
        if (!r.ok && /health is low/i.test(r.err)) {
          // what the skill advises (and a model would do): get away, eat, then fight on
          h.m.retreats = (h.m.retreats ?? 0) + 1;
          await h.call('flee', { distance: 10 });
          await h.call('eat', {});
        } else if (!r.ok && /No .*(hostile|target)|nothing to attack|can't see|no hostile/i.test(r.err)) await sleep(1000);
      }
      await sleep(500);
      const left = h.m.deaths ? null : alive(); // after a death the bot respawns far away and sees none
      const extra = { zombiesLeft: left, damage: Math.round(h.m.damage), minHealth: Math.round(h.m.minHealth), retreats: h.m.retreats ?? 0, calls: h.calls.length };
      if (!left && !h.m.deaths) t.succeed(extra);
      else t.fail(h.m.deaths ? 'died' : `${left} zombies left`, extra);
    },
  },
  {
    name: 'skeleton_sniper', keys: ['dirt', 'minHealth', 'skeletonAlive', 'interrupts'], slot: 17, id: 'Skel', group: 'combat', size: { x: 26, y: 10, z: 9 }, timeoutS: 200, env: { difficulty: 'normal' },
    about: 'A fenced-in skeleton with a bow on a pillar ~16 blocks away shoots while the bot digs 16 dirt (iron sword in inventory), then the bot idles in wait for 15 s (interruptible). Success = task done and alive; reports damage, DANGER aborts, whether the skeleton died.',
    async build(t) {
      await t.tub({ roof: { y: 6 } });
      await t.fill([1, -1, 1], [7, -1, 7], 'dirt');
      await t.fill([18, 0, 3], [20, 1, 5], 'stone_bricks');
      await t.fill([18, 2, 3], [20, 2, 5], 'oak_fence');
      await t.set([19, 2, 4], 'air');
    },
    async run(t) {
      const h = t.h;
      await t.place(h, [4, 0, 4], { items: [['iron_sword', 1], ['bread', 4]], yaw: 90 });
      await mc(`summon skeleton ${t.P(19, 2, 4)} {equipment:{mainhand:{id:"minecraft:bow",count:1}},PersistenceRequired:1b,CanPickUpLoot:0b}`);
      await sleep(1000);
      t.go();
      const r = await h.call('collect_block', { block: 'dirt', count: 16, maxDistance: 10 });
      const dirt = h.count('dirt');
      if (!h.m.deaths) await h.call('wait', { seconds: 15 });
      const skel = mobsNear(h.bot, 'skeleton', new Vec3(t.o.x + 19, t.o.y + 2, t.o.z + 4), 6).length;
      const extra = { dirt, damage: Math.round(h.m.damage), minHealth: Math.round(h.m.minHealth), dangerAborts: h.m.dangerNotices, interrupts: h.m.interrupts, skeletonAlive: skel > 0 };
      if (dirt >= 16 && !h.m.deaths) t.succeed(extra);
      else t.fail(h.m.deaths ? 'died' : `only ${dirt}/16 dirt: ${r.ok ? r.out.slice(0, 80) : r.err.slice(0, 80)}`, extra);
    },
  },
  {
    name: 'retreat', keys: ['nearestZombie'], slot: 18, id: 'Flee', group: 'combat', size: { x: 40, y: 8, z: 40 }, timeoutS: 120, env: { difficulty: 'normal' },
    about: 'Bot at 8/20 health, three zombies 4 blocks away on three sides, roofed 40x40 arena. Calls flee (distance 20), then idles 10 s. Success = alive, and >= 10 blocks from the nearest zombie when flee returns.',
    async build(t) { await t.tub({ roof: { y: 4 } }); },
    async run(t) {
      const h = t.h;
      await t.place(h, [20, 0, 20], { yaw: 180 });
      await sleep(2500);
      await mc(`damage ${h.username} 12 minecraft:generic`);
      await sleep(800);
      await mc(`effect give ${h.username} saturation 1 20 true`);
      for (const s of [[24, 0, 20], [20, 0, 24], [16, 0, 20]]) await mc(`summon zombie ${t.P(...s)} {IsBaby:0b,PersistenceRequired:1b,CanPickUpLoot:0b}`);
      await sleep(1200);
      h.resetMetrics();
      t.go();
      const r = await h.call('flee', { distance: 20 });
      const zs = mobsNear(h.bot, 'zombie', h.pos(), 64);
      const nearest = zs.length ? Math.min(...zs.map((z) => z.position.distanceTo(h.pos()))) : 99;
      if (!h.m.deaths) await h.call('wait', { seconds: 10 });
      const extra = { nearestZombie: +nearest.toFixed(1), damage: Math.round(h.m.damage), health: Math.round(h.bot.health ?? 0) };
      if (!h.m.deaths && nearest >= 10) t.succeed(extra);
      else t.fail(h.m.deaths ? 'died' : `nearest zombie ${nearest.toFixed(1)} blocks after flee (${r.ok ? r.out.slice(0, 60) : r.err.slice(0, 60)})`, extra);
    },
  },

  // ==================================================================== natural world
  {
    name: 'natural_wood', keys: ['logs', 'failedCalls'], id: 'Nat', group: 'natural', timeoutS: 280, env: { difficulty: 'easy', mobs: true }, natural: true,
    about: 'Fresh bot at world spawn (terrain restored from a snapshot taken on first use) runs collect_block log x8 repeatedly for 3 minutes. Success = >= 12 logs and no death; reports logs, stuck events, deaths.',
    async run(t) {
      const h = t.h;
      await t.place(h, [0, t.standY, 0]);
      t.go();
      const end = Date.now() + 180000;
      let fails = 0;
      while (Date.now() < end - 15000 && !h.m.deaths) {
        const left = Math.round((end - Date.now()) / 1000);
        // the skill's deadline is timeoutS - 10 (as in Agent), so it should wrap up by the 3-minute mark
        const r = await h.call('collect_block', { block: 'log', count: 8 }, { timeoutS: Math.min(180, left + 10) });
        if (!r.ok) { fails++; if (/Could not find|No .* within/i.test(r.err)) break; }
      }
      const logs = h.count(/_log$/);
      const extra = { logs, failedCalls: fails, calls: h.calls.length };
      if (logs >= 12 && !h.m.deaths) t.succeed(extra);
      else t.fail(h.m.deaths ? 'died' : `${logs} logs in 3 min`, extra);
    },
  },
];
