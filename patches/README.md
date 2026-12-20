# Library patches

`npm install` applies these with [patch-package](https://github.com/ds300/patch-package) (the `postinstall` script).
Each file is a diff against the exact package version in its name, so the patched packages are pinned to those
versions in `package.json`. To change a patch: edit the file in `node_modules/<package>/`, then run
`npx patch-package <package>`. If you upgrade a patched package, re-check every hunk against the new version
(some may be fixed upstream) and regenerate the patch.

## Credits / notice

Most of these patches come from **Mindcraft v0.2.0** (<https://github.com/mindcraft-bots/mindcraft>, commit `a678dd2`,
`patches/` folder), Copyright (c) 2024 Kolby Nottingham, released under the MIT License. They were adapted for
this project as described below; the parts marked `(Minecraft-AI)` in the code are ours (same MIT license as this project). The explanatory comments in the patched code are Mindcraft's; tags such as
`(y1c)` or `(w5)` refer to Mindcraft's own optimisation rounds.

MIT License text (from Mindcraft): Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following
conditions: The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## What each patch does

| Patch | Origin | Changes |
|---|---|---|
| `mineflayer+4.39.1.patch` | Mindcraft `mineflayer+4.39.0.patch`, re-based on 4.39.1 (all hunks still needed) | Per-window inventory `stateId` (one shared id made the server reject and resync clicks in a crafting table or chest); window-open wait is 4 s (`bot.windowOpenTimeout`) and can be cancelled with `bot.cancelWindowOpen()` (was 20 s, not cancellable); a dig the server silently refused is restored after 2 s instead of the block vanishing client-side; dig time for 1.21+ `incorrect_for_wooden_tool` blocks (ores, obsidian...) uses the pickaxe speed; `withdraw` works when the inventory has no empty slot but a stack of that item has room. |
| `mineflayer-pathfinder+2.4.5.patch` | Mindcraft, plus two additions of ours (marked `(Minecraft-AI)`) | Remembers failed moves and routes around them; waits for falling sand/gravel; re-plans after teleports; finishes a jump before stopping; ladders/vines/trapdoors; opens doors and gates (`canOpenDoors` now on by default); keeps the plan when the same goal is set again; walks out a search that timed out instead of failing; swimming (up/down, breathing before diving, currents); hazards (lava, fire, magma, cactus, berry bushes, farmland trampling); smarter block-placing and towering; A* tracks blocks left per position. Optional hooks (unused by us, inert unless set): `bot.pathfinder.holdUntil`, `bot.reserved_blocks`. `bot.pathfinder.prof` keeps self-contained counters of where executor ticks go. **Our additions:** `getMoveSwimOut` (a move from the water surface onto a bank one block above the water, which no Mindcraft move covered) and, in the executor, keeping forward+jump held while the bot is lifted out of the water onto that bank. |
| `mineflayer-collectblock+1.6.0.patch` | Mindcraft, adapted | Cancellable `collect`, pickup timeout for drops that can't be reached, land / surface before digging (dig speed), refuses to dig its own footing over a drop or a long dig under water. **Removed** Mindcraft-only code: the `COLLECT_PROF` profiling (`bot._cprof`), checks of Mindcraft's `bot.interrupt_code`, and the `bot._miningBlock` / `bot._digEndTime` flags its modes read. (Our skills don't call `bot.collectBlock.collect` today; the plugin is loaded for future use.) |
| `mineflayer-pvp+1.3.2.patch` | Mindcraft, unchanged | Listens to `physicsTick` instead of the deprecated `physicTick` (removes the deprecation warning at startup). |
| `prismarine-physics+1.11.1.patch` | Mindcraft, plus one addition of ours | Cave vines and weeping/twisting vines are climbable, as in the game. **Our addition:** on 1.13+ the bot counts as in water while any part of its box touches water (vanilla's rule; the 0.4-block shrink is the 1.12 rule). Without it the bot lost the in-water push that lifts a player over a bank and could not climb out of deep water onto a bank one block above the surface. |

Not ported: `minecraft-data+3.97.0` (fixes 1.21.6 protocol data only; we run 26.1), `prismarine-viewer` (not used),
`protodef+1.19.0` (only silences the "Chunk size is ... partial packet" console log, which our server doesn't produce).
