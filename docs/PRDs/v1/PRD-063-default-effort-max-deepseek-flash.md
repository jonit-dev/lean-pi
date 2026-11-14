# PRD-063 — DeepSeek V4.1 Flash starts at effort `max`

**Status:** NOT STARTED
**Priority:** P2 — AC-1 to AC-4 are open; a new install runs `deepseek-v4.1-flash` at the per-task effort, not at the owner's default of `max`.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None

Complexity factors: 5 implementation files (1). No new module, no schema, no external API.

## Context

Owner decision, 2026-11-14: "the effort pin default is max for deepseek v4.1 flash, but users can change if they want".

Today no default exists in code:

- The owner's machine runs at `max` because `~/.leanpi/model.json` holds `{"effort":"max"}`, a pick that `restoreRememberedModel` restores (`src/commands/model.ts:127-135`).
- A machine with no remembered pick has no effort pin. The compiler sets the effort for each task from `EFFORT_BY_COMPLEXITY` (`src/compiler/index.ts:85`). The start banner says "effort chosen per task" (`src/cli/bootstrap.ts:505` on `main`; the owner's WIP tree shifts these lines by three).
- When the operator hands the effort back to the router, `rememberManual` deletes the file (`src/commands/model.ts:107-113`, `src/commands/route.ts:119-121`). With a default of `max`, that choice must survive a restart.

Cost of the default, from 610 sessions (2026-10-27 to 2026-11-14), 99% of turns at `max`: reasoning is 22.7M of 40.9M output tokens (55%), about $13.60 of the $90.98 spend. Recorded as a known trade-off. The owner decided for `max`.

## Solution

1. One table in `src/commands/model.ts`: `DEFAULT_EFFORT_BY_MODEL = { "deepseek-v4.1-flash": "max" }`.
2. When no effort is remembered and the session's model id is in the table, the default is the level. One helper, `defaultEffortFor(config, model)`, consulted at both places that decide a level with no operator pick: the session-start install inside the thinking-install window (`src/index.ts:648-665`), so Pi's `thinking_level_select` does not record it as a hand pick, and the per-turn install (`src/index.ts:1025-1032`), where the compiled effort otherwise replaces the session level — without that second site the default dies on turn 1. It is deliberately not a route pin: a route pin is persisted by `rememberPins` (`src/index.ts:801`) and reported as Manual in the footer (`src/index.ts:668-669`), which the banner and AC-4 contradict. One in-memory flag in `src/commands/model.ts` carries the operator's `auto` choice: `restoreRememberedModel` sets it when it reads `auto`, `/route reset` sets it in the running session, and `defaultEffortFor` returns `undefined` while it is set — without it, `/route reset` would do nothing until restart, because the per-turn site re-installs `max` on the next turn.
3. The remembered file gains one value: `{"effort":"auto"}`. Only `/route reset` writes it (`src/commands/route.ts:114-121`) — the event the Context names as handing the effort back to the router. Add `effort` to the `routePins()` read at `route.ts:116`, before `clearRoutePins()` at `:117`, and pass `auto` only when one existed; a plain `/route reset` that never touched the effort must not switch the default off. `rememberManual` cannot infer it from an undefined effort: `clearPin` (`src/commands/model.ts:191`, `/model auto`) calls it with `effort: undefined` too, and there the hand-picked effort is deliberately kept, so "write `auto` when effort is undefined" would switch the default off for good. `restoreRememberedModel` reads `auto` as "no pin, no default". With `remember_manual_model: false` both functions return early (`model.ts:115,128`), nothing is remembered, so no `auto` is ever written and the default applies in every session.
4. The default applies to the parent session only. Subagent children keep PRD-049's routing.
5. The start banner names the level that is installed.

Risk: `pnpm bench:cost-gate` runs `deepseek-v4.1-flash`, but its LeanPi arm cannot see the default. The arm goes through `runTurn`, which never consults the route pins or the session's thinking level: it sets `cappedThinkingLevel(contract.reasoning.effort, declaredThinkingLevel(config, backend))` on every turn (`src/commands/session.ts:184-187,339-341`), and the arm is `src/bench/adapters.ts:234`. So no bench config changes. The check is that the arm's level really is unchanged: read the level the baseline arm ran at from its session rows, record it as documentation — the gate itself checks completeness, ratio and pass rate (`bench/cost/gate.mjs:62,73,82`), never the level, so the recorded level is a human-readable note, not an assertion. The level the baseline arm used is readable from its telemetry row (`reasoning` in `bench/out/cost-followup-20260922/attempts/leanpi-r1/telemetry.jsonl`).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Default effort | `session_start` (`src/index.ts:609`) → `installEffortPin`, and the per-turn install (`src/index.ts:1025-1032`) | One default helper consulted at both sites when no operator pick exists; neither site is a route pin | AC-1, AC-2 |
| Remembered `auto` | `rememberManual` / `restoreRememberedModel` (`src/commands/model.ts:107,127`) | The delete-file path stays for a hand-picked effort returned to the router; `auto` is written only by `/route reset` (`route.ts:114-121`), and only when an effort pin existed | AC-3 |
| Banner | `src/cli/bootstrap.ts:505` | "effort chosen per task" only when no pin is installed | AC-4 |

## Execution Phases

#### Phase 1: Default, change, remember
**Status:** NOT STARTED
**Files:** `src/commands/model.ts` (table, `auto` value, the in-memory `auto` flag), `src/commands/route.ts` (`/route reset` passes `auto` when an effort pin existed), `src/index.ts` (`session_start` branch and the per-turn install), `tests/commands/manual-mode.spec.ts`
**Implementation:** Write the failing tests first, through `activate`, the `session_start` hook and the per-turn install path, with a stub backend.
**Verification:** `corepack pnpm vitest run tests/commands/manual-mode.spec.ts`

- [ ] AC-1 [local]: A session on `deepseek-v4.1-flash` with no `model.json` starts with the thinking level `max`, and its first turn still runs at `max` — the per-turn install does not replace it with the compiled effort. proof: new test, red before / green after — Evidence: pending.
- [ ] AC-2 [local]: A session on a model outside the table starts with no effort pin. proof: same file — Evidence: pending.
- [ ] AC-3 [local]: After the operator picks another level or hands the effort back to the router, the choice holds on the next turn and after a restart. proof: same file, one case for each choice — Evidence: pending.

#### Phase 2: Banner and gates
**Status:** NOT STARTED
**Files:** `src/cli/bootstrap.ts` (banner), `bin/leanpi.js` (passes the banner its inputs), `bench/cost/baseline.json` (records the arm's level), `tests/cli-bootstrap.spec.ts`
**Implementation:** Show the installed level in the banner. `startupBanner` (`src/cli/bootstrap.ts:485` on `main`) is called from `bin/leanpi.js:123` before the session exists and takes no effort argument, so the banner computes the level itself from the same two inputs `session_start` will use: `DEFAULT_EFFORT_BY_MODEL` and `~/.leanpi/model.json`. Add the FR line for the default pin next to `FR-048` (`docs/PRDs/v1/ROADMAP.md:1779`) in the same commit (`src/CLAUDE.md:5`). For the cost gate, change no launch: the LeanPi arm goes through `runTurn` (`src/bench/adapters.ts:234`), which sets its level from `contract.reasoning.effort` under `declaredThinkingLevel` (`src/commands/session.ts:184-187,339-341`) and never reads the route pins or `$HOME/.leanpi/model.json`, so the default cannot reach it. Read the level the baseline arm actually ran at from its telemetry row (`bench/out/cost-followup-20260922/attempts/leanpi-r1/telemetry.jsonl`), record it beside `ratio` in `bench/cost/baseline.json` as documentation, and note in the PR that the gate enforces completeness, ratio and pass rate (`bench/cost/gate.mjs:62,73,82`) and not the level. `bench/cost/gate.mjs` is the entry point that runs the arm (`RUN_QUAD`, `:26`).
**Verification:** `corepack pnpm vitest run tests/cli-bootstrap.spec.ts`, then the full gates.

- [ ] AC-4 [local]: The start banner shows `max` for a default-pinned session. proof: `tests/cli-bootstrap.spec.ts` — Evidence: pending.
- [ ] AC-5 [local]: The cost gate's LeanPi arm runs at the same level as before this PRD — `runTurn` never consults the route pins, so the default cannot reach it — the level the baseline arm used is read from its telemetry row and recorded in `bench/cost/baseline.json` as documentation, with the gate still enforcing completeness, ratio and pass rate (`bench/cost/gate.mjs:62,73,82`) and not the level. proof: `LEANPI_COST_GATE=1 corepack pnpm bench:cost-gate` passes against the recorded baseline — Evidence: pending.
- [ ] AC-6 [local]: No regression. proof: `corepack pnpm test`, `corepack pnpm typecheck`, `corepack pnpm lint` exit 0 — Evidence: pending.
