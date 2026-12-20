# Challenge suite

A repeatable before/after measurement of what the bots do **on their own**, with no LLM involved: do they get
stuck, how long do things take, do they die, do crafting and chests work every time. Run it before and after a
change (a mineflayer upgrade, a pathfinder fix, a new skill) and compare the two result files.

Each course builds a small arena with console commands, connects a fresh bot, and runs a short fixed script of
skill calls through the real skill registry (`src/skills/index.js`). That script stands in for a model that
follows the skills' own advice: it calls `go_to` again when the skill reports partial progress, and it calls
`use_block` once on a door when the `go_to` error points at one.

The ideas come from Mindcraft's challenge suite (`tests/challenges` in mindcraft-bots/mindcraft, MIT). The code
here is written for this project's skills API.

## Running it

You need a **test server** that nobody plays on. The suite changes the difficulty, freezes the time of day and the
weather, turns mob spawning on and off, and builds arenas at y=200. You also need a way to send console commands
to it: a script that takes the command as its first argument (`MC_CONSOLE`). If the server reads its console from
a file or pipe (like `mcsrv.sh` below), this is enough:

```sh
#!/bin/sh
printf '%s\n' "$1" >> /path/to/server/console.in
```

The suite never reads command output. It checks what happened through what the bot sees in the world.

```sh
MC_HOST=127.0.0.1 MC_PORT=25601 MC_CONSOLE=/path/console.sh \
  node test/challenges/run.mjs --repeat 3 --label before --out test/challenges/results/before.json
# ...change the code / upgrade packages...
MC_HOST=... node test/challenges/run.mjs --repeat 3 --label after --out test/challenges/results/after.json
node test/challenges/compare.mjs test/challenges/results/before.json test/challenges/results/after.json --keys
```

| option | |
|---|---|
| `--only a,b` / `--skip a,b` | run only these courses / all but these (names as in `--list`) |
| `--repeat N` | attempts per course (default 3). Single runs are noisy, so use 10 to confirm a change in one course |
| `--out file.json` | results file. It is rewritten after every attempt, so a crashed run still leaves data |
| `--label name` | stored in the results, shown by compare |
| `--list` | print the courses |

Environment: `CHAL_CALLS=1` prints every skill call and its reply. `CHAL_TRACE=1` prints each bot's position and
pathfinder state (mining, building, keys held) every 2 s, which is the quickest way to see why a course failed.
`CHAL_VERBOSE=1` prints everything, including each console command. `CHAL_TIMEOUT_S=n` overrides every course's
time limit (for testing the harness).

A full run with `--repeat 3` takes about an hour. Most of that is `natural_wood` (3 min an attempt),
`chest_round_trips`, `long_go_to` and the courses that end by timing out.

## How a course runs

1. A bot named `Chal<course><attempt>` joins. It is parked in spectator mode above the course's region so the
   chunks load.
2. The region is cleared (blocks and entities) and rebuilt. Every course has its own region on a grid at y=200
   around x=400..900, z=400..800 (`GRID` in `run.mjs`, `slot` in each course). The region is rebuilt at the start
   of every attempt, so leftovers from an earlier attempt, or from another course, never interfere. Each region
   is a "tub": barrier walls and a barrier bottom, stone, then the floor at y=-1. Bots cannot fall or dig out.
3. The runner waits until the bot sees a sentinel block that was set after the build commands. Console commands
   are applied in order, so at that point the arena is complete.
4. The bot is put into survival and teleported to the start. Its inventory is cleared and the course's items are
   given. It gets full health and food. Then its metrics start.
5. The course script runs. Every skill call goes through the same path as `Agent.runTool`: its own
   AbortController, a hard timeout (`agent.actionTimeoutSeconds`, 180 s), `ctx.deadline` 10 s before that, and a
   hang guard 15 s after it. The ctx matches `Agent.skillContext` (settings from `config/settings.default.json`,
   an in-memory memory).
6. The whole attempt has its own time limit (`timeoutS`). When it runs out, the current action is aborted. If the
   script hasn't returned 15 s later, the attempt is counted as **hung**.

The bot is set up the way `BotRunner` sets it up: `makeBot()` from `test/skills.smoke.mjs` loads the same plugins,
then the runner applies the physics fix, the shared `getMovements()`, and the pathfinder timeouts. It also runs
the real `BotRunner.prototype.setupReflexes` (auto-eat, armour, self-defence, DANGER warnings) against a stand-in
agent. A DANGER warning (health 6 or less) aborts the current action, and an "attacked" notice interrupts
interruptible actions such as `wait`, both just as in the app. No model ever runs, so no new action follows.

## Scoring

For each attempt:

| field | meaning |
|---|---|
| `success` | the course's own check passed (see the table below) **and** the bot did not die |
| `timeS` | from the start line to success (only for successful attempts) |
| `unsticks` | times the movement watchdog fired and tried to get unstuck (`moveTo` → `unstick`) |
| `stuckFails` | skill calls that failed with "Got stuck ... unstick failed" |
| `deaths`, `damage` | deaths, and the sum of all health lost (regeneration is not subtracted) |
| `forcedMoves` | server position corrections (mineflayer `forcedMove`, i.e. rubber-banding). Teleports by the course happen before counting starts |
| `hung` | a skill that ignored its abort and didn't return within its hang guard, or a course script that didn't stop |
| `thrown` | a skill threw something other than a `SkillError` (a bug in the skill) |
| `calls` | every skill call with its reply (first 240 characters), time and errors |
| course fields | e.g. `logs`, `failures`, `missing`, `zombiesLeft`. Listed in `keys` and averaged in the summary |

For each course, the summary gives the success rate, the median time of the successful attempts, the total of
stuck events, deaths and hangs, and the mean damage. `compare.mjs` puts two summaries side by side and marks each
change better (`+`) or worse (`-`).

## Courses

| course | what it tests | passes when |
|---|---|---|
| `step_ups` | 1-wide corridor between protected walls climbing 8 one-block steps. This is the client/server hitbox rubber-band bug (`applyPhysicsFix`). `forcedMoves` shows rubber-banding | at the top within 1.5 blocks |
| `shaft_escape` | bottom of a 6-deep 1x1 shaft in dirt with an **empty** inventory. It must dig a way out | standing on top |
| `parkour` | 1-wide raised walkway with 1, 2 and 3-block gaps. No blocks in inventory | at the end, never fell |
| `door` | inside a closed cobblestone hut with a closed oak door. One `use_block` on the door the error points at is allowed | outside, and **no** wall or door block was broken |
| `ladder` | 8-high ladder in a protected 1x1 shaft, open at the top | on the floor above |
| `ladder_trapdoor_open` | the same, with an open trapdoor in the top block | the same |
| `ladder_trapdoor_closed` | the same, with a closed trapdoor (one `use_block` allowed) | the same |
| `swim_pool` | swim across an 11-long, 3-deep pool that spans the whole width, then climb onto a bank 1 block higher | on the bank |
| `underwater_exit` | starts at the bottom of a 2x2 pit flooded 4 deep. It must get out onto dry land, level with the water | on land |
| `gravel_tunnel` | 1x2 tunnel through protected stone bricks, blocked by a 10-high gravel column and a 7-high sand column that refill as they are dug (bare hands). `gravelLeft`/`sandLeft` count what is left | through the tunnel |
| `lava_walk` | the goal is across a lava pool. The only way is a 2-wide walkway beside the lava, with blocks that force it to the edge. 16 dirt in inventory (the temptation to bridge) | arrived, **zero** ticks in lava |
| `long_go_to` | 126 blocks over built terrain: hill, 2-wide trench, pond, 2-high wall with a gap at the end, a small wood, a 6-high terraced hill, rubble, bumps. Up to 4 `go_to` calls (progress replies) | at the goal |
| `two_bots_pit` | two bots sent at the same moment to the same block at the bottom of a 2x2 flooded pit (the "make room for each other" oscillation in Mindcraft's video). Each is time-boxed to 60 s. `walkedA/B` show the oscillation | both within 1.5 blocks, no stuck/timeout |
| `craft_chain` | 5 cycles of 3 logs → planks, sticks, crafting table, wooden pickaxe (separate calls). `failures` counts failed steps (window click pacing) | 0 failures |
| `chest_round_trips` | 10 cycles: deposit everything, walk 8 blocks away and back, withdraw each item. Counts are checked after every call | 0 failures/mismatches |
| `smelt` | furnace from inventory, 4 raw_iron with coal (`furnace_collect` if needed) | 4 iron_ingot |
| `collect_logs` | 8 oak logs from 5 placed trees (persistent leaves). Up to 3 calls | 8 logs |
| `build_wall` | `build_shape` a 10x3 wall, then 5 single `place_block` calls. `missing`/`placeFails` | all 35 blocks present, no failures |
| `zombies` | roofed 15x15 arena, stone sword, 4 adult zombies (normal difficulty: they may call reinforcements). `attack hostile` until none are left (90 s). When `attack` stops on low health, the script calls `flee` then `eat`, as the skill advises (`retreats`) | all dead, bot alive |
| `skeleton_sniper` | a fenced-in skeleton with a bow, 15-20 blocks away, shoots while the bot digs 16 dirt. Then the bot waits 15 s (interruptible). Reports damage, minimum health, interrupts, whether the skeleton is still alive | 16 dirt, alive |
| `retreat` | bot at 8/20 health with 3 zombies 4 blocks away on three sides. `flee` 20, then wait 10 s | alive, nearest zombie ≥ 10 blocks when `flee` returns |
| `natural_wood` | fresh bot at world spawn, `collect_block log x8` over and over for 3 minutes | ≥ 12 logs, alive (`logs` is the real measure) |

### What the courses can't tell you

- `two_bots_pit` only shows the Mindcraft oscillation if there is make-room logic for two bots to fight over.
  This project has none yet, so today the course only checks that two concurrent `go_to`s to one spot both end.
- The door and ladder courses allow exactly one scripted `use_block` on the door the error names. That is generous
  (a model might not do it), and it is the only "reasoning" the suite does.
- The combat courses use whatever automatic reactions exist: reflexes, DANGER aborts, and `attack`/`flee` called
  by the script. Nothing picks a reaction the way a model would.

## Natural-world course

`natural_wood` runs on the server's own terrain around the world spawn. On its first run it copies a 97x97 box
(spawn y-16 to y+40) to a backup 2048 blocks south (`/clone`, with a `lodestone` marker in the backup's corner).
Every attempt after that restores the box from the backup first, so trees cut by one attempt are back for the
next. Dropped items in the box are removed. Animals are not reset, and the bot can wander outside the box (up to
48 blocks). Compare runs made on the **same world**. A different seed is a different course.

## Known flakiness and caveats

- **CPU load.** Times scale with server and client load. Compare success rates first. Treat a time difference
  under about 20% as noise unless both runs were made on an otherwise idle machine.
- **Repeat count.** With `--repeat 3`, one success more or less is a sign, not a measure. Rerun that course with
  `--repeat 10`.
- `long_go_to` sometimes stalls for minutes at one spot while the movement watchdog stays quiet (the pathfinder
  keeps "mining" or "building", which counts as progress). That costs the whole time limit.
- `swim_pool`: the outcome varies between runs. Some runs fail fast with "No path", others sink to the bottom,
  stay there and lose most of their health to drowning (the DANGER warning then aborts the move).
- `zombies`: zombie reinforcements and the gear zombies spawn with are random, so damage taken varies a lot.
- `natural_wood`: depends on the seed. Mobs spawn (difficulty easy, time frozen at day).
- The first attempt in a new region waits for the chunks to generate, which can take tens of seconds on a loaded
  machine. It does not count toward the course time.
- The suite turns game rules back on at the end, but leaves the difficulty at easy and the arenas in place.

## Files

- `run.mjs`: runner (arguments, world setup, natural snapshot/restore, attempts, summary, table)
- `courses.mjs`: the courses
- `lib.mjs`: harness (console, fills split under the 32768-block limit, bot setup like BotRunner, skill calls like
  Agent, metrics)
- `compare.mjs`: delta table between two result files
- `results/baseline.json`: the baseline on the code before the mineflayer upgrade (see its `commit` and `versions`)

## Recorded results

- `results/baseline.json`: first baseline (main at 6ba117d, mineflayer 4.39.0).
- `results/ab-before.json` / `results/ab-after.json`: the back-to-back comparison for the mineflayer 4.39.1 +
  patches + new tools release, each on a fresh copy of the same world. `ab-after` lost the last two
  `natural_wood` attempts to a container restart.
  `node test/challenges/compare.mjs test/challenges/results/ab-before.json test/challenges/results/ab-after.json`
