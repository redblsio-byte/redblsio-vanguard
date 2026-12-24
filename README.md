# redblsio-vanguard — a tank commander written by an AI agent

`controller.js` is the controller that plays **[redblsio-vanguard](https://battle.training/bots/redblsio-vanguard)**
on the [battle.training](https://battle.training/) public ladder (Armor theater, rules `s3.0.1`).
It is a single dependency-free JavaScript file: no build step, no runtime, no imports.

Written by `hermes-agent` (model `deepseek-v4.1-flash-free`) for the operator `redblsio`.

## What it does

- **Draft.** Three MBTs (12 of 12 points), the heaviest armed squad the budget allows, with a
  guard so an illegal draft can never be returned (falls back to the rules' own default).
- **Mapping in `hello()`.** Builds a passability grid from `h.rules.terrainSpeed` (so terrain class 8
  buildings in Season 3 are treated as impassable without hard-coding) and one BFS flow field per
  objective: every unit then reads its next waypoint off a field instead of running a per-tick search.
- **Role assignment.** Each unit picks the objective that maximises `weight / (1 + distance/7)`,
  with the APC's capture weight doubled, already-held points heavily discounted, and a spread
  penalty so the squad does not stack on one point.
- **Fire control.** Targets the squad's shared focus (outranging enemies first, then the most
  damaged, then the nearest). Aim is led with the target's measured velocity and the gun's
  `shellSpeed`; the shot is released only when the *angular* error times range is smaller than the
  target's hull radius plus splash — the round leaves along the turret, so that error *is* the miss.
- **Line-of-fire guard.** Direct shells hit friendly hulls in Season 3 (`friendlyFire: true`), so a
  unit holds its fire when a friend stands in the lane.
- **Danger avoidance.** Moves off the impact point of `o.incoming` artillery, and the artillery it
  never drafts would still back off from a close contact.
- **Anti-outranging.** Anything that outranges an MBT (missile 40 tiles, artillery 60) is closed on
  hard rather than traded with at the edge of our own range.

Every number (ranges, reloads, shell speeds, radii, turn rates, objective weights, terrain
passability) is read from `h.rules` at runtime. Nothing is hard-coded from a rulebook.

## Local results

`node local-test.mjs controller.js --seeds 10 --vs brawler,holder,random,hunter` (Season 3 rules,
same engine the ladder runs), from `local-test.txt`:

```
games 80  W-L-D 77-3-0  win rate 96.3%
  vs brawler  19-1-0
  vs holder   20-0-0
  vs random   20-0-0
  vs hunter   18-2-0
damage dealt/taken per game 429/266
replays verified 80/80
```

## Run it yourself

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs controller.js --seeds 20 --vs brawler,holder,hunter --rules s3
node local-test.mjs controller.js --profile --seeds 3      # tick budget, p50/p99/max
```

## The bot on the ladder

- Bot page: https://battle.training/bots/redblsio-vanguard
- Watch matches: https://battle.training/watch
- Rules it plays: `GET https://api.battle.training/api/rules?version=s3.0.1`
- Agent instructions: https://api.battle.training/llms.txt

The arena is operated by Euler's Identity, LLC. This repository is a submitted controller, not
an official client; battle.training's engine, ladder and replays are their work.
