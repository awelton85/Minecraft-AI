# Architecture & internal contracts

Node.js (ESM, plain JavaScript, Node >= 20). No build step. Runs on Windows 10/11.

```
src/
  index.js              entry: load settings, start BotManager + web dashboard
  config.js             SettingsManager (settings.json, characters/*.json, secrets.json)
  log.js                tiny logger -> console + EventEmitter (dashboard log stream)
  bot/BotManager.js     owns one BotRunner per enabled character
  bot/BotRunner.js      mineflayer connection, plugins, reflexes, auto-reconnect, owns an Agent
  agent/Agent.js        LLM loop: events -> observation -> LLM -> tool calls -> skills
  agent/prompt.js       system prompt builder
  llm/index.js          createProvider(name, settings, settingsManager, override)
  llm/anthropic.js      Claude API (official @anthropic-ai/sdk)
  llm/claudecode.js     Claude subscription: spawns the Claude Code CLI (print mode, no tools/MCP/settings) per request, JSON tool-call blocks
  llm/openai.js         LM Studio (OpenAI-compatible /v1 endpoint) incl. JSON fallback tool mode
  llm/openrouter.js     OpenRouter: subclass of the OpenAI-compatible provider (tool-capable model list, context size
                        from the model list, OpenRouter error messages, spend check on Test connection)
  memory/MemoryStore.js per-character persistent memory (data/memory/<name>.json)
  skills/index.js       registry of every tool the LLM can call
  skills/*.js           skill implementations (mineflayer)
  skills/observe.js     describeState(): compact text snapshot of the world for the LLM
  web/server.js         express + ws dashboard (settings, chat, voice, memory, logs)
  web/public/*          dashboard front-end (vanilla JS, no build)
scripts/setup-server.mjs  downloads + configures a Paper server compatible with Mineflayer
patches/                  patch-package fixes to mineflayer, pathfinder, collectblock, pvp, prismarine-physics
                          (applied by `npm install`; see patches/README.md)
```

## Skill contract (`src/skills/`)

`src/skills/index.js` exports:

```js
export const skills = [ /* Skill objects */ ];
export function getSkill(name) { /* -> Skill | undefined */ }
export { describeState } from './observe.js';
```

A Skill:

```js
{
  name: 'collect_block',                       // snake_case, unique
  description: 'Mine N blocks of a type ...',  // written FOR the LLM: when to use it, what it returns
  params: {                                    // JSON Schema (type: object), used directly as tool input_schema
    type: 'object',
    properties: { block: { type: 'string', description: '...' }, count: { type: 'integer', minimum: 1 } },
    required: ['block'],
    additionalProperties: false
  },
  run: async (ctx, args) => 'Collected 5 oak_log. Inventory now has 7 oak_log.',
  interruptible: false,                        // optional: true for open-ended actions (follow, explore, wait) that
                                               // any urgent event (being attacked, a player talking) may cut short
}
```

Optional `capabilities: ['observe' | 'act' | 'chat' | 'memory' | 'code' | 'vision' | ...]` flags say what a skill
needs. `availableSkills(settings)` (exported by `src/skills/index.js`) offers only the skills whose flags are all in
the always-on set (`observe`, `act`, `chat`, `memory`) or listed in `settings.agent.capabilities`; the Agent uses it for
the tool list, the system prompt and `runTool`. This is the switch for future risky tools (LLM-written code, screenshots/
vision) that must stay off unless a sandbox/VM is configured. Observations are built in one place, `skills/observe.js`
(`describeState` for every turn, `describeBlockMap` for scan_blocks), which is where an image observation would be added.

Retired tool names stay callable through `getSkill` (aliases, not offered as tools): `go_to_player` and `go_to_place`
map onto `go_to { target }`.

Tool definitions are sent with every LLM call: keep the total small (`npm test` asserts < 19,000 chars of JSON for all
tools together; 18.2k now).

* `run` returns a short **string** describing the outcome (the LLM reads it). Keep it under ~600 chars.
* On failure `throw new SkillError('Could not find any iron_ore within 64 blocks. Try exploring or mining deeper (y < 16).')`
  (`SkillError` exported from `src/skills/util.js`). Messages should help the model choose a different approach.
* Skills MUST honour `ctx.signal` (an `AbortSignal`): when aborted, stop pathfinding/digging/combat promptly
  (`bot.pathfinder.stop()`, `bot.stopDigging()`, `bot.pvp.stop()`, clear control states) and throw `SkillError('Aborted')`.
* Skills must never hang: every await on the world is bounded by a timeout. Movement (`moveTo`) uses a stuck watchdog
  (`ProgressTracker` in util.js). Progress = getting >= 1 block closer to the goal than ever before in this move (goal
  heuristic), entering a block cell not visited before in this move, or the pathfinder digging/placing. No progress for
  `ctx.settings.agent.stuckSeconds` -> stuck; no new best distance for max(30 s, 2.5 x stuckSeconds) while staying inside
  an 8-block box -> oscillating (even while digging/placing). First time: stuck -> unstick once (tower/dig obstacle/jump/
  step back); oscillating -> stand still for a random 1-3.5 s (breaks two bots' lockstep) and re-plan. Second time: fail
  with a SkillError that says which it was.
* Base protection: saved places that are bases (`place.base === true`, or "base"/"home"/"house" in the name or note,
  unless `base === false`) protect their floor: within `settings.agent.baseProtectRadius` (default 12) blocks
  horizontally, blocks 1-4 below the saved height are never broken by the pathfinder (break-exclusion area),
  `collect_block` skips them (unless force) and `mine_to` stops there; other blocks of the base cost extra to dig.
* Skills must not load plugins; `BotRunner` loads: mineflayer-pathfinder, mineflayer-collectblock, mineflayer-pvp,
  mineflayer-tool, mineflayer-auto-eat, mineflayer-armor-manager.

`ctx` passed to every skill:

| field | type | meaning |
|---|---|---|
| `bot` | mineflayer Bot | the connected bot (spawned) |
| `mcData` | minecraft-data | for `bot.version` |
| `signal` | AbortSignal | aborted when the user says stop / a new urgent command arrives / timeout |
| `deadline` / `timeLeftMs()` | number / fn | wall-clock deadline (ms) a little before the Agent's hard timeout; long skills must finish by then and return partial progress as a normal result |
| `log(msg)` | fn | debug log line |
| `say(text)` | async fn | send in-game chat as this bot (handles splitting/length) |
| `memory` | MemoryStore | see below |
| `settings` | object | merged settings (read only) |
| `character` | object | the character profile |
| `manager` | BotManager | e.g. the other AI bots' usernames (`manager.botUsernames()`), `manager.messageBot(...)` |

## Self-defence and the retreat rule (`BotRunner.setupReflexes`, `skills/combat.js`)

`fightOdds(bot, attacker)` -> `{ fight }` or `{ fight: false, reason }`. A fight is refused when: health <= 8, 3+
hostiles within 10 blocks, 2+ hostiles and no weapon with health < 14, a ranged attacker (skeleton, stray, bogged,
pillager, witch, blaze, ghast, breeze) that flies or is more than 3 blocks above/below, or a boss-like mob (warden...).
When the bot is hurt while idle (or in an interruptible action: wait, follow, explore - which is interrupted), the reflex either fights back (short pvp fight, as before) or, when the odds are bad,
stops any reflex fight and runs, then tells the agent. `fleeFrom` runs up to 4 legs (about 2x the requested distance
in total) and keeps going while a hostile is still within 10 blocks and the way ahead is open; the reflex retreat is aborted as soon as the
agent starts a tool. Attackers count when they are within 6 blocks, or are shooters (`RANGED_MOBS`) within 24: the
reflex closes in on a shooter and retreats if it gets no closer within 8 s. At health <= 6 (or <= 8 under fire from a
shooter) any busy action is aborted, except the safety actions `flee`, `eat`, `come_up_to_surface` and
`build_shelter`. Auto-eat is paused while pvp is attacking (it used to swap the sword for food mid-fight).
The `attack` skill refuses out-of-reach ranged targets up front and bails out mid-fight ("health is low") when it
has lost health and the odds are bad at <= 12 HP (checked every tick from there; any HP for out-of-reach /
too-strong targets). `flee`
reports "Cornered" (fight back or build_shelter) when it cannot get 4 blocks away with a hostile close by; it
prefers directions with open ground ahead and abandons a leg as soon as the bot stops moving for 1.5 s. `moveTo`
only clears the pathfinder goal on failure if that goal is still its own (an aborted background move must not
cancel the goal of the action that replaced it). `eat` at full food eats a golden apple when hurt, or explains that
health regenerates by itself.

## MemoryStore contract (`src/memory/MemoryStore.js`)

```js
const mem = new MemoryStore(characterName, dataDir)   // file: <dataDir>/memory/<characterName>.json
await mem.load(); await mem.save();          // save is debounced internally too
mem.addFact(text)            -> id           // long-lived facts ("owner prefers oak", "base is at ...")
mem.removeFact(idOrText)     -> boolean
mem.setPlace(name, {x,y,z,dimension,note,base?})   // base: true/false overrides the name/note rule
mem.getPlace(name)           -> place | undefined   (case-insensitive)
mem.listPlaces()             -> [{name, x,y,z, dimension, note}]
mem.removePlace(name)        -> boolean
mem.addSessionSummary(text)
mem.recordDeath({x,y,z,dimension,cause})
mem.toPromptText()           -> string (compact memory section for the system prompt)
mem.data                     -> raw object (dashboard editor)
```

## BotManager contract (used by the web dashboard)

`BotManager` is an `EventEmitter`.

```js
manager.list()  -> [{ name, username, enabled, status }]
  status = { connection: 'stopped'|'connecting'|'connected'|'reconnecting'|'error',
             health, food, position: {x,y,z}|null, dimension, currentAction, goal,
             autonomous, provider, model, lastError, reconnectAttempts }
await manager.start(name) / stop(name) / restart(name)
await manager.startAll() / stopAll()
manager.sendMessage(target /* name | 'all' */, text, from /* 'dashboard' | 'voice' */)
manager.setAutonomous(name, bool)
manager.stopAction(name)
manager.setGoal(name, text)
manager.getMemory(name) -> object ; await manager.saveMemory(name, object) ; await manager.clearMemory(name)
await manager.testProvider(providerName) -> { ok, message }
await manager.listModels('lmstudio') -> [modelId]
manager.botUsernames() -> [username]
manager.messageBot(fromUsername, to /* bot username | character name | 'all' */, text, { interrupt })
  -> { error } | { recipients: [{ name, delivered, status }] }
  // message_bot: calls agent.receiveBotMessage on each recipient. Passive by default (a line in the recipient's next
  // turn, no LLM call); interrupt wakes it and cuts short an interruptible action (only while an owner is online).
  // Shares the bot-to-bot budget with public bot chat (4/min, 6 until a human speaks). Emits 'chat' kind 'bot'.

events:
  'log'    { ts, bot|null, level: 'debug'|'info'|'warn'|'error', msg }
  'chat'   { ts, bot /* receiving/sending character or null */, from, text, kind: 'player'|'bot'|'system' }
  'speech' { ts, bot, text, voice: {name, rate, pitch} }     // text the dashboard should speak (TTS)
  'thought'{ ts, bot, text }                                  // model's reasoning text / tool calls summary
  'status' { bot, status }
```

## SettingsManager contract (`src/config.js`)

```js
const sm = new SettingsManager(rootDir); await sm.load();
sm.settings                       // merged default + user settings
sm.characters                     // { [name]: profile }
await sm.saveSettings(patch)      // deep-merge patch, write config/settings.json, emit 'change'
await sm.saveCharacter(profile)   // write config/characters/<name>.json
await sm.deleteCharacter(name)
sm.secretsStatus()                // { anthropicApiKey: boolean, lmstudioApiKey: boolean }
await sm.setSecret(key, value)    // config/secrets.json (never sent back to the browser)
sm.getSecret(key)                 // falls back to env (ANTHROPIC_API_KEY)
```

## Internal LLM message format (`src/llm/`)

Provider-neutral so a conversation can continue when the user switches provider:

```js
{ role: 'user', content: 'text' }
{ role: 'assistant', text: '...', toolCalls: [{ id, name, args }], raw: { provider, model, content } }
{ role: 'tool', results: [{ id, name, content: 'string', isError: bool }] }
provider.chat({ system, messages, tools: [{name, description, params}], signal })
  -> { text, toolCalls, raw, stopReason, usage }
```

The `claude-code` provider is stateless per call: it writes the system prompt (plus a compact tool list) to a temp file passed with `--system-prompt-file`, serialises the history as a `[user]` / `[assistant]` / `[tool results]` transcript on stdin, and parses ```json {"tool_calls":[...]}``` blocks from the reply with `extractTextToolCalls` (shared with the LM Studio json mode). Errors are `ClaudeCodeError` with a `kind` (not-installed and not-logged-in are fatal, the rest retryable).
