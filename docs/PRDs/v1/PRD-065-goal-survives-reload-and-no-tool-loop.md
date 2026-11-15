# PRD-065 — A running goal survives a reload, reports a stalled turn, and cannot ping-pong without tools

**Status:** NOT STARTED
**Priority:** P1 — three ways a running `/goal` dies with no message: an activation rebind orphans it (AC-2), a turn with no completed reply skips the continuation silently (AC-3), and PRD-064's guard exemption opened a no-tool loop with no cap (AC-1). RESTART: continue with the next phase.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** PRD-064 (shipped v0.1.28)

Complexity factors: 3 implementation files (`src/goal/continue.ts`, `src/goal/command.ts`, `src/index.ts`) (1). No new module, no schema change, no external API.

## Context

Owner report, 2026-11-15: "there's a bug where goal is dropped out of nowhere i guess when this context exhaustion happens", after PRD-064 shipped. An independent review (opus, thinking high) and a session mine found three separate causes, one of them introduced by PRD-064.

**1. PRD-064 opened a loop with no bound.** The guard exemption lets a no-tool continuation turn that ends `BLOCKED:` (or `GOAL_MET`) reach its check (verify) turn. The guard only tests `GOAL_CONTINUE_PREFIX` turns, so a no-tool *check* turn with no marker falls through to the plain continuation prompt, and the cycle repeats. Reproduced against `dist/` with `DEFAULT_MAX_TURNS = 0`: 14 turns, all `continue`, `turns_used 14`, `active true`, no stop. A model that alternates a marked reply and an unmarked one never stops.

**2. The goal is bound to a session id that changes on every activation.** `src/index.ts:1341` creates LeanPi's own `SessionManager` inside `activate()`, and its id is written into `goal.json` (`src/goal/state.ts:207`, `isRunningHere`). Pi re-runs the extension on `/reload` (`agent-session.js:3016-3048`) and re-creates the runtime on `/new`, `/resume`, `/fork`, so the id changes while the conversation does not; `isRunningHere` is then false and the goal stops feeding prompts. Pi's own session id is stable: `SessionManager.open` reads it back from the session file header (`session-manager.js:722`), and the runtime already exposes it as `ctx.sessionManager.getSessionId()` (`src/index.ts:502`). PRD-064 only announces this loss at `session_start`; it does not fix the cause.

**3. A settled turn that did not complete skips the continuation in silence.** `src/goal/continue.ts:59` returns `undefined` when `!turn.completed`, saving nothing and notifying nothing. Observed live in this repo's own session: `.leanpi/goal.json` has `active: true`, `turns_used: 0`, mtime 19:09:23Z, never rewritten across ~12 turns, while `.leanpi/artifacts/01a1e09c-fd18-…` shows the session id did match. The turn ended with a tool-call message and the operator's next message landed before any `stopReason: "stop"` reply; every later settle took the same silent branch. Same branch on a real overflow Pi could not recover from, and on a provider error after retries.

Owner-visible evidence of the symptom that PRD-064 fixed (kept here because it seeds AC-4's fixture): `~/.pi/agent/sessions/--home-joao-projects-threenative-threenative-live-studio--/2026-11-15T04-08-41-514Z_01a1dd64-….jsonl` rows 2131-2132 (continuation prompt, reply `BLOCKED: working context exhausted mid-goal — …`, no tool call), 2144 (check turn), 2165 (claim repeated → parked). That project's `goal.json` stands at `active: false, blocked: true, turns_used: 4`, written 19:09:46Z.

A fourth, smaller loss is fixed with AC-4: bare `/goal` reports an `active` goal of another session (`src/goal/command.ts:99`) but falls through for a `blocked` one, and with an active PRD it then **saves a derived goal over the parked record** (`command.ts:114`) — the owner's own goal text and session binding gone.

```mermaid
flowchart TD
  A[turn settles] --> B{completed?}
  B -- no --> C[today: return undefined, silent<br/>proposed: notify 'goal paused']
  B -- yes --> D{isRunningHere?}
  D -- no --> E[today: silent<br/>proposed: bind to Pi's session id]
  D -- yes --> F{asked by a goal prompt?}
  F -- continue, no tools, unmarked --> G[stop: no tool call]
  F -- continue, no tools, marked --> H[check / verify turn]
  F -- check/verify, no tools, unmarked --> I[proposed: stop, bounded at 2]
  F -- tools --> J[next continuation turn]
  H --> J
```

## Solution

1. `src/goal/continue.ts`: bound the no-tool cycle without a new state field. The guard also fires when the turn answered a check or verify prompt and made no tool call:

   ```ts
   const challenged = turn.ask?.startsWith(GOAL_BLOCKED_PREFIX) === true || turn.ask?.startsWith(GOAL_VERIFY_PREFIX) === true;
   if (!turn.usedTools && ((turn.ask?.startsWith(GOAL_CONTINUE_PREFIX) && !blocked && last !== "GOAL_MET") || challenged)) {
       return stop("BLOCKED: a goal turn made no tool call — your next message resumes the goal", true);
   }
   ```

   A marked no-tool continuation turn still reaches its check or verify turn (PRD-064 AC-1/AC-2), a check turn that repeats the claim still stops as verified, and the cycle is bounded at two no-tool turns. No `GoalState` field, so old records keep working.

2. `src/goal/continue.ts` + `src/index.ts`: a third outcome, `{ paused: string }`, when the goal runs here, the turn was not aborted, and the reply did not complete. `agent_settled` notifies it once (`goal paused — …; your next message resumes it`) and leaves the goal `active`. An aborted turn (Escape) stays silent: the operator ended it on purpose.

3. `src/index.ts` + `src/goal/command.ts`: the goal binds to Pi's session id. One holder in `activate()` (`let liveSessionId: string | undefined`), set from `ctx.sessionManager.getSessionId()` in `session_start`, and read by the three goal consumers: `registerGoalCommands({ sessionId: () => … })`, `installTurnHooks({ sessionId })`, and `workingStateSourcesFor`'s goal source, plus `statusExtras().goal`. Old records carrying a LeanPi id fall to the PRD-064 notice once, which is honest and costs no migration.

4. `src/goal/command.ts`: bare `/goal` reports a `blocked` record instead of deriving over it — `running.active || running.blocked` takes the notice path, and the derived-goal save stays the empty-state path only.

Not in scope: a judge that classifies `BLOCKED` reasons, auto-resume across processes, and migrating the other LeanPi session-scoped stores (recap, cost, artifacts) to Pi's id.

Risk: `MAX_TURNS`/`MAX_COST` stay 0 by default, so the caps are not a backstop; AC-1 is the bound. The session-id switch changes which id a *new* goal is written with; nothing reads the old id except `isRunningHere`.

## Acceptance Criteria

- [ ] AC-1 [local; actor: agent]: Through `goalContinuation`, a goal cannot ping-pong without tools: a no-tool continuation turn that ends `BLOCKED: <reason>` gets its check turn, and a no-tool **check** turn with no marker stops the goal (`a goal turn made no tool call`), `active: false`. A 14-turn loop must not be reachable. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-1"`, red first on the shipped v0.1.28 code (loop reproduces: `turns_used 14`, `active true`). — Evidence: pending.
- [ ] AC-2 [local; actor: agent]: A settled turn of a running goal that did not complete (last reply `stopReason: "error"`, or no reply text) notifies `goal paused — ` once and leaves `goal.json` `active: true` with `turns_used` unchanged. An aborted turn notifies nothing. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-2"`, red first (today: no notify, no save). — Evidence: pending.
- [ ] AC-3 [local; actor: agent]: Through `activate()`, `/goal <text>` writes `session_id` equal to `ctx.sessionManager.getSessionId()` (Pi's id), not LeanPi's `SessionManager` id, so a second `activate()` on the same conversation (what `/reload` and `/resume` do) still runs the goal: after re-activating with the same `ctx.sessionManager` id, a settled turn sends the `↻ goal still active:` prompt. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-3"`. — Evidence: pending.
- [ ] AC-4 [local; actor: agent]: Bare `/goal` with a `blocked` record and an active PRD reports the blocked goal (`⚠️ a goal stopped and waits for you: "…"`) and leaves `goal.json` byte-identical; the derived-goal path is reached only with no record at all. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-4"`, red first (today the record is replaced by a derived goal). — Evidence: pending.
- [ ] AC-5 [local; actor: agent]: No regression. proof: `pnpm test`, `pnpm typecheck`, `pnpm lint` all exit 0, and PRD-064's AC-1 to AC-5 stay green. — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Bounded no-tool cycle | `agent_end` (`src/index.ts:1222`) → `goalContinuation` (`src/goal/continue.ts:42`) | Keeps PRD-064's marker-first order; the check/verify turn becomes the last no-tool turn | AC-1 |
| Stalled-turn notice | `agent_settled` → `ctx.ui.notify` (`src/index.ts:1242`) | The silent `!turn.completed` return | AC-2 |
| Stable goal session id | `session_start` (`src/index.ts:611`) → `/goal` write (`command.ts:77`), `agent_settled` read, `statusExtras().goal` | LeanPi's per-activation `SessionManager` id (`src/index.ts:1341`) | AC-3 |
| Parked-goal report | bare `/goal` (`src/goal/command.ts:96-114`) | The derived-goal save that overwrote a `blocked` record | AC-4 |

## Execution Phases

#### Phase 1: The no-tool cycle is bounded and a stalled turn says so
**Status:** NOT STARTED
**ACs:** AC-1, AC-2
**Files:** `src/goal/continue.ts` (guard condition, `paused` outcome), `src/index.ts` (notify the paused outcome at the `agent_settled` call site), `tests/goal/goal-continue.test.ts`.
**Implementation:** Write AC-1 and AC-2 first and see them fail. Add the `challenged` term to the guard. Add `{ paused: string }` to `GoalNext` and return it (instead of `undefined`) when `isRunningHere(goal, sessionId)` and `!turn.completed` and the turn was not aborted; `SettledTurn` gains `aborted?: boolean`, filled from `event.aborted` at the call site. Keep the aborted case silent.
**Verification:** E1 — `pnpm vitest run tests/goal/goal-continue.test.ts` (AC-1, AC-2 green; the shipped-code red recorded on the AC). The AC-1 test drives `goalContinuation` 14 times with the alternating marker pattern and asserts a stop by turn 2, so the loop cannot come back.
**Checkpoint:** pending

#### Phase 2: The goal binds to Pi's session id, and bare `/goal` keeps a parked record
**Status:** NOT STARTED
**ACs:** AC-3, AC-4
**Files:** `src/index.ts` (the live-id holder, `session_start`, three goal consumers), `src/goal/command.ts` (getter in `GoalCommandDeps`, blocked-goal notice), `tests/goal/goal-continue.test.ts`.
**Implementation:** Write AC-3 and AC-4 first (red). Replace `sessionId: manager.getSessionId()` with a getter over the id set at `session_start` from `ctx.sessionManager.getSessionId()`, for the goal command, the turn hooks, the working-state goal source and `statusExtras().goal`. `GoalCommandDeps.sessionId` becomes `string | (() => string | undefined)` or its callers pass a getter — one shape, used by all of them. In the handler, `running.active || running.blocked` returns the notice; a new `blockedGoalNotice(goal)` sits beside `earlierGoalNotice`.
**Verification:** E1 — `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-3"`, then `-t "AC-4"`. E2 — the final gates once: `pnpm test`, `pnpm typecheck`, `pnpm lint`.
**Checkpoint:** pending

After release, one check that is not a box: in the next long goal session, confirm the goal is still active after an `/reload` or a restart with `-c`, and that no `↻ goal still active:` turn is followed by a no-tool unmarked reply that keeps the goal alive.
