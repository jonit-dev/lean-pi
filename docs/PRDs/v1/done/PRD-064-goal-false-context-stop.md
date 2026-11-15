# PRD-064 — A goal does not stop on a false "context exhausted" claim

**Status:** DONE — 2026-11-15. Every phase and acceptance box verified.
**Priority:** P1 — AC-1 to AC-5 are open; a running `/goal` stops with work left and waits for the owner, which breaks the unattended run that `/goal` exists for (FR-130–136).
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None

Complexity factors: 2 implementation files (1). No new module, no schema, no external API.

## Context

Owner report, 2026-11-15: "leanpi stops goals out of nowhere, exhaust context".

Evidence: session `~/.pi/agent/sessions/--home-joao-projects-threenative-threenative-live-studio--/2026-11-15T04-08-41-514Z_01a1dd64-9f2a-740f-babe-c414bca94cd8.jsonl`, model `deepseek-v4.1-flash`, context ceiling 400,000 tokens.

Three causes, each one read from the session rows:

1. **The model guesses its context level, and the guess is wrong.** Nothing in the prompt states the real number. After the compaction at 17:36Z (383,851 → 46,058 tokens) the model's reasoning says "~18% context left" at 120,830 tokens, "~10%" at 140,063, "~3%" at 159,368 and "~1-2%" at 164,677. The real level at the last row is 41% in use. The same belief appears before each earlier stop (rows 1441 and 1609). Pi compacts automatically, so the context level is not a reason to stop at any value.
2. **The no-tool guard runs before the `BLOCKED` check turn.** Row 2132 answers a `↻ goal still active:` turn with no tool call and the last line `BLOCKED: working context exhausted mid-goal … nothing here is waiting on a decision from you`. `src/goal/continue.ts:63` stops the goal with "a goal turn made no tool call". The check turn at `continue.ts:70-74` ("That blocks one part, not the goal…") is not reached. A `GOAL_MET` on a no-tool continuation turn skips its verify turn the same way.
3. **The prompt offers two endings only.** The model's reasoning at row 2132: "Neither applies cleanly … the harness demands one of the two lines", so it wrote `BLOCKED` for a reason that the owner cannot unblock.

A separate finding in the same session: no goal was running from 04:08Z to 18:04Z. The goal of the earlier session (`2026-11-14T23-57-10…`, 8 goal turns) is bound to that session by `isRunningHere` (`src/goal/state.ts:201`). The owner typed "resume from where you stopped" and later "just dont stop the goal", the turn ended at 06:38Z, and the session sat idle for 10 hours. Bare `/goal` reports an earlier session's goal (`src/goal/command.ts:91-93`), but nothing says so at session start.

```mermaid
flowchart TD
  A[continuation turn settles] --> B{last line}
  B -- "BLOCKED: reason" --> C[check turn: work on the other parts]
  B -- GOAL_MET --> D[verify turn]
  B -- no marker --> E{tool call made?}
  E -- no --> F[stop: no tool call]
  E -- yes --> G[next continuation turn + real context line]
  C --> G
  D --> G
```

Today the `E` test runs first, so `C` and `D` are skipped on a no-tool turn.

## Solution

1. `src/goal/continue.ts`: the no-tool guard applies only to a reply with no marker. One condition: `&& !blocked && last !== "GOAL_MET"`. A marked reply goes to its check or verify turn. The loop stays bounded: a check turn that repeats `BLOCKED` stops at `continue.ts:62`, and an unmarked no-tool continuation turn still stops at the guard.
2. `SettledTurn` gains `contextPercent?: number`. `src/index.ts:1222` fills it from `ctx.getContextUsage()?.percent`, the same Pi number the footer shows (`src/index.ts:1603`). All three continuation prompts end with one line from one helper:
   - with a number: `Context: 41% of the window is in use. LeanPi compacts it automatically. The context level is not a reason to stop, to hand off or to write BLOCKED.`
   - with no number (right after a compaction): the same line without the first sentence.
3. `src/index.ts` `session_start`: when `goal.json` holds an `active` or `blocked` goal of another session, send one `ctx.ui.notify` with the text that bare `/goal` already uses (`command.ts:92`). Reuse that string through one exported function. No auto-resume: the owner decides, as `command.ts:89-91` states.

Not in scope: a judge that classifies `BLOCKED` reasons, and auto-resume of an earlier session's goal.

Risk: the context line is in the newest user message only, so the cached prefix of PRD-060 does not change.

## Acceptance Criteria

- [x] AC-1 [local]: A continuation turn with no tool call and the last line `BLOCKED: <reason>` gets the `↻ goal claimed blocked, check it:` turn, and the goal stays active. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-1"` — Evidence: 1 passed. Red first: the same test failed with the goal stopped (`stopped: "BLOCKED: a goal turn made no tool call — your next message resumes the goal"`) because the guard ran before the check turn. Green after adding `&& !blocked && last !== "GOAL_MET"` to the guard at `src/goal/continue.ts:75`: `continue` starts with `GOAL_BLOCKED_PREFIX` and `store.load().active === true`.
- [x] AC-2 [local]: A continuation turn with no tool call and the last line `GOAL_MET` gets the `↻ goal claimed met, verify it:` turn. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-2"` — Evidence: 1 passed; red first (`expected false to be true` — the guard stopped the goal instead of opening the verify turn). Green: `continue` starts with `GOAL_VERIFY_PREFIX`, goal still `active`.
- [x] AC-3 [local]: A continuation turn with no tool call and no marker still stops with "a goal turn made no tool call". proof: the existing test "stops when a continuation turn makes no tool call, so it cannot spin" stays green — Evidence: `pnpm vitest run tests/goal/goal-continue.test.ts -t "no tool call"` 1 passed, and the whole file 14/14.
- [x] AC-4 [local]: Through `activate()`, the message that `pi.sendUserMessage` receives after a settled goal turn contains `Context: 41% of the window is in use` when `getContextUsage` returns `percent: 41`, and contains no `Context:` number when `percent` is `null`. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-4"` — Evidence: 1 passed. Red first: the sent prompt ended at `… end with the line BLOCKED: <reason>.` with no `Context:` line. Green: `percent: 41` gives the sentence, `percent: null` gives `LeanPi compacts it automatically. …` with no number. One helper (`contextNote`, `src/goal/continue.ts:44`) ends all three prompts; `src/index.ts:1237` fills `contextPercent` from `ctx.getContextUsage()?.percent`, the same number the footer shows.
- [x] AC-5 [local]: Through `activate()`, `session_start` with a `goal.json` that is `active` under another session id calls `ctx.ui.notify` with "a goal from an earlier session is not running here", and does not call it for a goal of this session. proof: `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-5"` — Evidence: 1 passed; red first (`expected false to be true` — no notify at all). Green: the record with `session_id: "an-earlier-session"` notifies once, a goal set through `/goal` in that same session does not. The string is `earlierGoalNotice` (`src/goal/command.ts:44`), used by bare `/goal` and by `session_start` (`src/index.ts:611`), which checks `stored.active || stored.blocked` against `deps.sessionId()` and never resumes.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Marker before no-tool guard | `agent_end` (`src/index.ts:1137`) → `goalContinuation` (`src/goal/continue.ts:42`) | The guard at `continue.ts:63` keeps its unmarked case | AC-1, AC-2, AC-3 |
| Real context line | `agent_end` → `goalContinuation` → `pi.sendUserMessage` (`src/index.ts:1234`) | Added to the three existing prompts; no second prompt path | AC-4 |
| Earlier-session notice | `session_start` (`src/index.ts:609`) → `ctx.ui.notify` | Shares the string of `src/goal/command.ts:92` | AC-5 |

## Execution Phases

#### Phase 1: A marked reply reaches its check turn, with the real context level
**Status:** DONE
**Files:** `src/goal/continue.ts` (guard condition, `contextPercent`, one prompt-line helper), `src/index.ts` (pass `contextPercent` at `:1222`), `tests/goal/goal-continue.test.ts`.
**Implementation:** Write the AC-1, AC-2 and AC-4 tests first and see them fail (red) for the missing behavior. Then change the guard condition and add the context line. AC-4 extends the existing "goal continuation through activate()" harness, which already stubs `getContextUsage`.
**Verification:** `pnpm vitest run tests/goal/goal-continue.test.ts` — AC-1 to AC-4 green, red shown first for AC-1, AC-2 and AC-4. Done: 14/14 green, with the red runs recorded in AC-1, AC-2 and AC-4. `pnpm` is not on this shell's PATH; the same binaries ran as `npx --no-install vitest` / `tsc` / `oxlint`.

#### Phase 2: Session start says when an earlier goal is not running
**Status:** DONE
**Files:** `src/goal/command.ts` (export the notice string), `src/index.ts` (`session_start`), `tests/goal/goal-continue.test.ts`.
**Implementation:** Write the AC-5 test first (red). In `session_start`, load the goal store; when the record is `active` or `blocked` and `isRunningHere` is false, notify once.
**Verification:** `pnpm vitest run tests/goal/goal-continue.test.ts -t "AC-5"`, then the final gates one time: `pnpm test`, `pnpm typecheck`, `pnpm lint`. Done: AC-5 green (red first), then `vitest run` 178 files / 1217 tests passed, 12 skipped; `tsc --noEmit` exit 0; `oxlint src tests` exit 0 (warnings only, all pre-existing — none in `src/goal/*` or the test file).

After release, one check that is not a box: mine the next long goal session for a no-tool `BLOCKED:` ending whose reason names context (signature in the memory note `mine-pi-sessions-for-bugs`).
