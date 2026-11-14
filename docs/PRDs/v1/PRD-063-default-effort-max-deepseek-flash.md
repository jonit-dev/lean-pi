# PRD-063 — DeepSeek V4.1 Flash starts at effort `max`

**Status:** NOT STARTED
**Priority:** P2 — AC-1 to AC-4 are open; a new install runs `deepseek-v4.1-flash` at the per-task effort, not at the owner's default of `max`.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None

Complexity factors: 3 implementation files (1). No new module, no schema, no external API.

## Context

Owner decision, 2026-11-14: "the effort pin default is max for deepseek v4.1 flash, but users can change if they want".

Today no default exists in code:

- The owner's machine runs at `max` because `~/.leanpi/model.json` holds `{"effort":"max"}`, a pick that `restoreRememberedModel` restores (`src/commands/model.ts:127-135`).
- A machine with no remembered pick has no effort pin. The compiler sets the effort for each task from `EFFORT_BY_COMPLEXITY` (`src/compiler/index.ts:85`). The start banner says "effort chosen per task" (`src/cli/bootstrap.ts:505` on `main`; the owner's WIP tree shifts these lines by three).
- When the operator hands the effort back to the router, `rememberManual` deletes the file (`src/commands/model.ts:107-113`, `src/commands/route.ts:119-121`). With a default of `max`, that choice must survive a restart.

Cost of the default, from 610 sessions (2026-10-27 to 2026-11-14), 99% of turns at `max`: reasoning is 22.7M of 40.9M output tokens (55%), about $13.60 of the $90.98 spend. Recorded as a known trade-off. The owner decided for `max`.

## Solution

1. One table in `src/commands/model.ts`: `DEFAULT_EFFORT_BY_MODEL = { "deepseek-v4.1-flash": "max" }`.
2. At session start, when no effort is remembered and the session's model id is in the table, install that level as the effort pin. Use the existing `installEffortPin` path inside the thinking-install window (`src/index.ts:648-665`), so Pi's `thinking_level_select` does not record it as a hand pick.
3. The remembered file gains one value: `{"effort":"auto"}`. `rememberManual` writes it when the operator returns the effort to the router. `restoreRememberedModel` reads it as "no pin, no default". A hand-picked level works as today.
4. The default applies to the parent session only. Subagent children keep PRD-049's routing.
5. The start banner names the level that is installed.

Risk: `pnpm bench:cost-gate` runs `deepseek-v4.1-flash`. If the bench session picks up the default, its cost ratio moves. The bench must state its effort explicitly, so the gate keeps measuring the same thing.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Default effort | `session_start` (`src/index.ts:609`) → `installEffortPin` | Adds one branch when `routePins().effort` is undefined | AC-1, AC-2 |
| Remembered `auto` | `rememberManual` / `restoreRememberedModel` (`src/commands/model.ts:107,127`) | The delete-file path stays for an empty state with no default model | AC-3 |
| Banner | `src/cli/bootstrap.ts:505` | "effort chosen per task" only when no pin is installed | AC-4 |

## Execution Phases

#### Phase 1: Default, change, remember
**Status:** NOT STARTED
**Files:** `src/commands/model.ts` (table, `auto` value), `src/index.ts` (`session_start` branch), `tests/commands/manual-mode.spec.ts`
**Implementation:** Write the failing tests first, through `activate` and the `session_start` hook with a stub backend.
**Verification:** `corepack pnpm vitest run tests/commands/manual-mode.spec.ts`

- [ ] AC-1 [local]: A session on `deepseek-v4.1-flash` with no `model.json` starts with the thinking level `max`. proof: new test, red before / green after — Evidence: pending.
- [ ] AC-2 [local]: A session on a model outside the table starts with no effort pin. proof: same file — Evidence: pending.
- [ ] AC-3 [local]: After the operator picks another level or returns the effort to the router, a restart keeps that choice. proof: same file, one case for each choice — Evidence: pending.

#### Phase 2: Banner and gates
**Status:** NOT STARTED
**Files:** `src/cli/bootstrap.ts` (banner), `bin/leanpi.js` (passes the banner its inputs), `bench/` config (explicit effort), `tests/cli-bootstrap.spec.ts`
**Implementation:** Show the installed level in the banner. `startupBanner` (`src/cli/bootstrap.ts:485` on `main`) is called from `bin/leanpi.js:123` before the session exists and takes no effort argument, so the banner computes the level itself from the same two inputs `session_start` will use: `DEFAULT_EFFORT_BY_MODEL` and `~/.leanpi/model.json`. Add the FR line for the default pin next to `FR-048` (`docs/PRDs/v1/ROADMAP.md:1779`) in the same commit (`src/CLAUDE.md:5`). Pin the bench effort where the bench launches the LeanPi arm: `bench/out/four-way-20260921/run-quad.mjs:431` extends `process.env`, and the remembered pick is `$HOME/.leanpi/model.json` (`src/commands/model.ts:91-93`), so today that arm silently inherits whatever the operator's home holds — `max` here — and `bench/cost/baseline.json` records no effort at all. State the level explicitly in the arm's launch and record it beside `ratio`, so the gate stops depending on a file in `$HOME`. `bench/cost/gate.mjs` is the entry point that runs it (`RUN_QUAD`, `:26`).
**Verification:** `corepack pnpm vitest run tests/cli-bootstrap.spec.ts`, then the full gates.

- [ ] AC-4 [local]: The start banner shows `max` for a default-pinned session. proof: `tests/cli-bootstrap.spec.ts` — Evidence: pending.
- [ ] AC-5 [local]: The cost gate measures the same effort as before this PRD — `max` — now stated in the arm's launch and recorded in `bench/cost/baseline.json` instead of inherited from `$HOME/.leanpi/model.json`. proof: `LEANPI_COST_GATE=1 corepack pnpm bench:cost-gate` passes against the recorded baseline — Evidence: pending.
- [ ] AC-6 [local]: No regression. proof: `corepack pnpm test`, `corepack pnpm typecheck`, `corepack pnpm lint` exit 0 — Evidence: pending.
