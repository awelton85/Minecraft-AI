#!/usr/bin/env node
// Challenge suite: repeatable before/after measurement of the bots' automatic behaviour (no LLM).
//
//   node test/challenges/run.mjs [--only a,b] [--skip a,b] [--repeat N] [--out results.json] [--label name] [--list]
//
// env: MC_HOST (127.0.0.1)  MC_PORT (25565)  MC_CONSOLE  (required: a script that sends its first argument as a
//      server console command, e.g. appends it to the server's stdin)  CHAL_VERBOSE=1 / CHAL_CALLS=1 for detail.
// See test/challenges/README.md.
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Attempt, AttemptAbort, mc, gamerule, sleep, median, withTimeout } from './lib.mjs';
import { courses } from './courses.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
if (argv.includes('--list')) {
  for (const c of courses) console.log(`${c.name.padEnd(18)} ${c.group.padEnd(10)} ${c.about}`);
  process.exit(0);
}
if (!process.env.MC_CONSOLE) { console.error('MC_CONSOLE is not set (see test/challenges/README.md)'); process.exit(2); }
const only = opt('only', '') ? opt('only').split(',') : null;
const skip = opt('skip', '') ? opt('skip').split(',') : [];
const REPEAT = Number(opt('repeat', 3));
const OUT = opt('out', null);
const LABEL = opt('label', 'run');
for (const n of only ?? []) if (!courses.some((c) => c.name === n)) { console.error(`unknown course ${n}`); process.exit(2); }
const selected = courses.filter((c) => (!only || only.includes(c.name)) && !skip.includes(c.name));

// Each course gets its own region high above the terrain, on a grid away from the world spawn.
const GRID = { x: 400, y: 200, z: 400, dx: 160, dz: 80, cols: 4 };
function originOf(course) {
  const i = course.slot; // fixed per course, so adding courses never moves another course's region
  return { x: GRID.x + (i % GRID.cols) * GRID.dx, y: GRID.y, z: GRID.z + Math.floor(i / GRID.cols) * GRID.dz };
}

// ------------------------------------------------------------------ world setup
async function worldEnv(env = {}) {
  await mc('time set 1000');
  await mc('weather clear 1000000');
  await gamerule('advance_time', 'doDaylightCycle', 'false');
  await gamerule('advance_weather', 'doWeatherCycle', 'false');
  await gamerule('spawn_mobs', 'doMobSpawning', env.mobs ? 'true' : 'false');
  await gamerule('spawn_phantoms', 'doInsomnia', 'false');
  await mc(`difficulty ${env.difficulty ?? 'easy'}`);
}

/** Default course preparation: spectator bot parked above the region, region cleared and rebuilt, then a sync. */
async function prepareArena(t) {
  const h = await t.newBot();
  const { x: W, y: H, z: D } = t.size();
  await t.park(h, [Math.floor(W / 2), H + 4, Math.floor(D / 2)]);
  await t.clearRegion();
  await t.course.build(t);
  await t.sync();
}

// Natural world: a box around the world spawn, snapshotted once to a far-away backup and restored before each attempt.
const NAT = { r: 48, below: 16, above: 40, backupDz: 2048 };
async function prepareNatural(t) {
  const h = await t.newBot();
  const sp = h.bot.spawnPoint ?? h.bot.entity.position;
  const sx = Math.floor(sp.x), sz = Math.floor(sp.z), sy = Math.floor(sp.y);
  const y1 = sy - NAT.below, y2 = sy + NAT.above;
  const [x1, x2, z1, z2] = [sx - NAT.r, sx + NAT.r, sz - NAT.r, sz + NAT.r];
  const bz = NAT.backupDz;
  t.o = { x: sx, y: 0, z: sz };
  t.size = () => ({ x: 1, y: 1, z: 1 });
  await mc(`forceload add ${x1} ${z1} ${x2} ${z2}`);
  await mc(`forceload add ${x1} ${z1 + bz} ${x2} ${z2 + bz}`);
  // visit the backup area so it is generated and loaded, then look for the snapshot marker
  await t.park(h, [0, y2 + 10, bz]);
  const marker = [-NAT.r, y1 - 1, bz - NAT.r];
  const have = await t.waitBlock(marker, 'lodestone', 3000);
  const layers = Math.max(1, Math.floor(32768 / ((2 * NAT.r + 1) ** 2)));
  const cloneAll = async (fromDz, toDz) => {
    for (let y = y1; y <= y2; y += layers) {
      const ye = Math.min(y2, y + layers - 1);
      await mc(`clone ${x1} ${y} ${z1 + fromDz} ${x2} ${ye} ${z2 + fromDz} ${x1} ${y} ${z1 + toDz}`);
    }
  };
  await t.park(h, [0, y2 + 10, 0]); // make sure the natural area is loaded too
  if (!have) {
    console.log(`   natural: taking snapshot of ${x1},${y1},${z1} .. ${x2},${y2},${z2} (spawn ${sx} ${sy} ${sz})`);
    await cloneAll(0, bz);
    await t.park(h, [0, y2 + 10, bz]);
    await t.set(marker, 'lodestone');
    if (!(await t.waitBlock(marker, 'lodestone', 30000))) throw new Error('natural snapshot did not complete');
    await t.park(h, [0, y2 + 10, 0]);
  } else {
    await cloneAll(bz, 0);
  }
  await mc(`kill @e[type=item,x=${x1},y=${y1},z=${z1},dx=${2 * NAT.r},dy=${y2 - y1},dz=${2 * NAT.r}]`);
  // sync: a sentinel in the air above the box
  await t.set([0, y2 + 2, 0], 'gold_block');
  if (!(await t.waitBlock([0, y2 + 2, 0], 'gold_block', 30000))) throw new Error('natural restore did not complete');
  await t.set([0, y2 + 2, 0], 'air');
  await mc('forceload remove all');
  // standing height: first solid, non-leaf block from the top of the box down at the spawn column
  let standY = sy;
  for (let y = y2; y >= y1; y--) {
    const n = t.blockName(0, y, 0);
    if (n && n !== 'air' && n !== 'gold_block' && !/leaves|water|lava|grass$|short_grass|tall_grass|fern|flower|snow$/.test(n)) { standY = y + 1; break; }
  }
  t.standY = standY;
}

// ------------------------------------------------------------------ one attempt
async function runAttempt(course, index) {
  const t = new Attempt(course, originOf(course), index);
  const rec = { attempt: index, success: false };
  let runP = null;
  try {
    await worldEnv(course.env);
    await withTimeout((course.natural ? prepareNatural : prepareArena)(t), 240000);
    let timer;
    runP = course.run(t);
    const limitS = Number(process.env.CHAL_TIMEOUT_S) || course.timeoutS;
    const timedOut = await Promise.race([
      runP.then(() => false),
      new Promise((res) => { timer = setTimeout(() => res(true), limitS * 1000); }),
    ]).finally(() => clearTimeout(timer));
    if (timedOut) {
      t.aborted = true;
      for (const h of t.handles) h.abortAction('course timeout');
      rec.timeout = true;
      const settled = await withTimeout(runP.catch(() => {}), 15000).then(() => true, () => false);
      if (!settled) rec.hungCourse = true;
      t.fail(`course timeout after ${limitS}s`);
    }
  } catch (e) {
    if (!(e instanceof AttemptAbort)) {
      rec.error = String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ');
      t.fail(`harness error: ${e?.message ?? e}`);
    }
  }
  Object.assign(rec, t.result);
  const ms = t.handles.map((h) => h.m).filter(Boolean);
  const sum = (k) => ms.reduce((a, m) => a + (m[k] || 0), 0);
  rec.deaths = sum('deaths');
  rec.damage = Math.round(sum('damage'));
  rec.unsticks = sum('unsticks');
  rec.stuckFails = sum('stuckFails');
  rec.forcedMoves = sum('forcedMoves');
  rec.hung = sum('hung') + (rec.hungCourse ? 1 : 0);
  rec.thrown = sum('thrown');
  rec.lavaTicks = sum('lavaTicks');
  if (rec.deaths && rec.success) { rec.success = false; rec.reason = 'died'; }
  rec.elapsedS = +((Date.now() - (t.tStart ?? t.t0)) / 1000).toFixed(1);
  rec.calls = t.handles.flatMap((h) => h.calls.map((c) => ({ bot: h.username, name: c.name, ok: c.ok, ms: c.ms, msg: (c.out ?? c.err ?? '').slice(0, 240), ...(c.hung ? { hung: true } : {}), ...(c.thrown ? { thrown: c.stack } : {}) })));
  rec.notes = t.handles.flatMap((h) => h.notes).slice(0, 40);
  if (rec.timeS !== undefined) rec.timeS = +rec.timeS.toFixed(1);
  for (const h of t.handles) await h.quit();
  if (course.cleanup) await course.cleanup(t).catch(() => {});
  return rec;
}

function summarize(attempts, keys) {
  const ok = attempts.filter((a) => a.success);
  const mean = (k) => +(attempts.reduce((s, a) => s + (a[k] || 0), 0) / attempts.length).toFixed(1);
  return {
    runs: attempts.length,
    successes: ok.length,
    successRate: +(ok.length / attempts.length).toFixed(2),
    medianTimeS: median(ok.map((a) => a.timeS)),
    stuck: attempts.reduce((s, a) => s + a.unsticks + a.stuckFails, 0),
    unsticks: attempts.reduce((s, a) => s + a.unsticks, 0),
    stuckFails: attempts.reduce((s, a) => s + a.stuckFails, 0),
    deaths: attempts.reduce((s, a) => s + a.deaths, 0),
    meanDamage: mean('damage'),
    forcedMoves: attempts.reduce((s, a) => s + a.forcedMoves, 0),
    hung: attempts.reduce((s, a) => s + a.hung, 0),
    thrown: attempts.reduce((s, a) => s + a.thrown, 0),
    timeouts: attempts.filter((a) => a.timeout).length,
    harnessErrors: attempts.filter((a) => a.error).length,
    keys: Object.fromEntries((keys ?? []).map((k) => {
      const v = attempts.map((a) => a[k]).filter((x) => x !== undefined && x !== null).map(Number);
      return [k, v.length ? +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(2) : null];
    })),
  };
}

export function table(results) {
  const rows = [['course', 'ok', 'median s', 'stuck', 'deaths', 'dmg', 'rubber', 'hung', 'notes']];
  for (const [name, r] of Object.entries(results.courses)) {
    const s = r.summary;
    const fails = r.attempts.filter((a) => !a.success).map((a) => a.reason).filter(Boolean);
    rows.push([name, `${s.successes}/${s.runs}`, s.medianTimeS ?? '-', String(s.stuck), String(s.deaths), String(s.meanDamage), String(s.forcedMoves),
      String(s.hung + s.thrown + (s.harnessErrors ? ` E${s.harnessErrors}` : '')), (fails[0] ?? '').slice(0, 70)]);
  }
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r, j) => r.map((c, i) => String(c).padEnd(w[i])).join('  ') + (j === 0 ? '\n' + w.map((n) => '-'.repeat(n)).join('  ') : '')).join('\n');
}

// ------------------------------------------------------------------ main
async function main() {
  const pkg = (p) => { try { return JSON.parse(readFileSync(path.join(ROOT, 'node_modules', p, 'package.json'), 'utf8')).version; } catch { return null; } };
  let commit = null;
  try { commit = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim() + (execSync('git status --porcelain -- src', { cwd: ROOT }).toString().trim() ? '+dirty' : ''); } catch { /* not a git checkout */ }
  const results = {
    label: LABEL, date: new Date().toISOString(), commit, repeat: REPEAT,
    versions: { mineflayer: pkg('mineflayer'), pathfinder: pkg('mineflayer-pathfinder'), physics: pkg('prismarine-physics'), node: process.version },
    server: `${process.env.MC_HOST ?? '127.0.0.1'}:${process.env.MC_PORT ?? 25565}`,
    courses: {},
  };
  const save = () => { if (OUT) { mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true }); writeFileSync(OUT, JSON.stringify(results, null, 2)); } };
  console.log(`Challenge suite "${LABEL}": ${selected.length} courses x ${REPEAT}, mineflayer ${results.versions.mineflayer}, commit ${commit}`);
  for (const course of selected) {
    const attempts = [];
    for (let i = 1; i <= REPEAT; i++) {
      const t0 = Date.now();
      const a = await runAttempt(course, i);
      attempts.push(a);
      console.log(`${course.name} #${i}: ${a.success ? 'PASS' : 'FAIL'} ${a.timeS !== undefined ? a.timeS + 's' : ''} ${a.success ? '' : a.reason ?? ''} [stuck ${a.unsticks}/${a.stuckFails}, deaths ${a.deaths}, dmg ${a.damage}, rubber ${a.forcedMoves}${a.hung ? ', HUNG ' + a.hung : ''}${a.thrown ? ', threw ' + a.thrown : ''}] (${Math.round((Date.now() - t0) / 1000)}s wall)`);
      results.courses[course.name] = { group: course.group, about: course.about, summary: summarize(attempts, course.keys), attempts };
      save();
      await sleep(1500);
    }
  }
  try { await worldEnv({ difficulty: 'easy', mobs: true }); await gamerule('advance_time', 'doDaylightCycle', 'true'); await gamerule('advance_weather', 'doWeatherCycle', 'true'); } catch { /* ignore */ }
  console.log('\n' + table(results));
  save();
  if (OUT) console.log(`\nwrote ${OUT}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
