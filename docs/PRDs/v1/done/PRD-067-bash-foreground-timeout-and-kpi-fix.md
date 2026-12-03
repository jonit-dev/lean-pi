# PRD-067 — Foreground bash cannot freeze a session, and `pnpm kpi` runs on pi-subagents 0.88

**Status:** DONE — 2026-12-02. All acceptance criteria and phases verified.
**Priority:** P0 — 120 foreground `bash` calls froze turns for up to 3,600 s (including an operator-aborted 53-minute hang and a 2,400,000 s 32-bit timer overflow), and `pnpm kpi` crashes with `ENOTDIR` on every machine running `pi-subagents` 0.88.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None

Complexity factors: 3 implementation files (`src/cli/background.ts`, `src/core/tools.ts`, `scripts/ux-kpi.mjs`) (1). No new module, no schema change, no external API.

## Context

Mined on 2026-12-02 from 257 non-tmp Pi session JSONL files in `~/.pi/agent/sessions/` (2026-11-14 to 2026-12-02, 675.6 MB, 38,928 assistant messages, 43,670 tool results, $50.85 spend).

| # | Finding | Session evidence | Root cause (verified in code) |
|---|---|---|---|
| F1 | ❌ Foreground `bash` freezes sessions for 10–60 minutes | 4,766 `bash` calls passed `timeout > 300`; 120 calls auto-backgrounded at `90 s`–`2,400,000 s` (`3600 s` ×5, `3000 s` ×5, `2400 s` ×24, `1800 s` ×6, `900 s` ×11). 71 of 91 turn aborts (78%) occurred after `bash`. Example: `2026-11-22T02-20-26-701Z_01a2010e-08cd-70fa-bced-cffff9eb84c0.jsonl` L675–679 passed `timeout: 4200` on a `sleep 240` loop (`05:26:28` → `06:19:48`, 53 min silent hang) until aborted with `"are you stuck? wtf?"`. | `pi-patty-bg-tasks` (`node_modules/pi-patty-bg-tasks/src/tools/bash.ts:117`) sets `timeoutMs: p.timeout ? p.timeout * 1000 : DEFAULT_TIMEOUT_MS` (default 120 s) with no upper bound. `src/cli/background.ts:135` forwards `bash` without clamping foreground timeouts. |
| F2 | ❌ Millisecond-scale `timeout` values overflow Node's 32-bit timer | `2026-11-29T07-54-09-961Z_01a2264c-14a8-765f-aae6-6899eac7c151.jsonl` L662–663 passed `timeout: 2400000` (`cp ...` auto-backgrounded immediately with `"auto-backgrounded after 2400000s"`). | `2_400_000 * 1000 = 2.4e9 > 2_147_483_647` (`INT32_MAX`). Node `setTimeout` overflows and fires in `1 ms`, immediately backgrounding a short copy. Same unguarded `timeout` pass-through exists on `execute` (`src/core/tools.ts:45-54`). |
| F3 | ⚠️ `sleep` guard steers models into foreground `until` waits | 151 `Blocked: sleep N` errors caused 1,033 unblocked bypasses (840 `while`/`until`/`for` loops + 193 chained `&&`/`;` commands), many paired with multi-thousand-second `timeout` overrides (e.g. `2026-12-02T04-41-58-926Z_01a2350f-358d-743e-be1b-d0e49d54190d.jsonl` L739 auto-backgrounded after `3000 s`). | `SLEEP_WAIT_GUIDANCE` (`node_modules/pi-patty-bg-tasks/src/lifecycle.ts:415-421`) and `bash.ts:75` tell models to poll in an `until` loop without warning them to set `run_in_background: true` for waits over 60 s. |
| F4 | ❌ `pnpm kpi` crashes with `ENOTDIR` | Running `node scripts/ux-kpi.mjs --days 18 --json` fails immediately on `scandir '/home/joao/.pi/agent/sessions/.pi-subagents-fork-cleanup'`. | `pi-subagents@0.88.1` (PRD-066) writes a regular marker file `.pi-subagents-fork-cleanup` in `~/.pi/agent/sessions/`. `loadSources` (`scripts/ux-kpi.mjs:257-258`) calls `readdirSync(join(sessions, dir))` on every entry without checking `isDirectory()`. |

## Solution

```mermaid
flowchart TD
  A[bash call] --> E{run_in_background?}
  E -- true --> F[pass through to upstream]
  E -- false --> B{positive timeout >= 60000?}
  B -- yes --> C[normalize ms to seconds]
  B -- no --> D[keep seconds or upstream default]
  C --> G[clamp positive timeout to 1..300s]
  D --> G
  G --> H[auto-background <= 300s + append run_in_background hint if clamped]
```

1. **Wrap `bash` in `src/cli/background.ts` (`boundForegroundTimeout`):** Compose with `reportEmptyOutput(bash)` at `src/cli/background.ts:135`.
   - Export `MAX_FOREGROUND_TIMEOUT_SECONDS = 300` and `MS_TIMEOUT_THRESHOLD = 60_000`.
   - For foreground calls, when `params.timeout` is a positive finite number `>= 60_000`, treat it as milliseconds (`Math.max(1, Math.round(timeout / 1000))`) so `2400000` becomes `2400 s` instead of overflowing `setTimeout`.
   - When `!params.run_in_background`, clamp normalized `timeout` to `[1, MAX_FOREGROUND_TIMEOUT_SECONDS]` (leaving omitted and zero `timeout` untouched so upstream's 120 s default still governs normal commands). If the command auto-backgrounds after clamping, append one note to the text block telling the model the foreground ceiling was `300s` and future long waits should use `run_in_background: true` with `jobs` / `monitor`.
   - Replace `Blocked: sleep` guidance with options for background jobs or monitoring.
   - Replace the unwrapped foreground-loop nudge in `bash`'s `promptGuidelines` with explicit guidance: never pass `timeout > 300` on foreground `bash`; use `run_in_background: true` + `jobs action='attach'` or `monitor` for long builds, CI waits, or polling loops.
2. **Guard `execute` in `src/core/tools.ts` (`boundedCommand`):** In `src/core/tools.ts:45-54`, apply the same millisecond normalization (`>= 60_000` -> seconds) and clamp `<= 2_147_483` (max safe 32-bit `setTimeout` seconds) so `execute` cannot overflow either.
3. **Fix `scripts/ux-kpi.mjs` and add `long_fg_bash` KPI:**
   - At `scripts/ux-kpi.mjs:257-260`, read `readdirSync(sessions, { withFileTypes: true })` and skip any entry where `!entry.isDirectory()`.
   - Record in `sessionCalls` whether a foreground `bash` call requested more than 300 seconds after unit normalization (excluding `run_in_background: true`), and add `{ id: "long_fg_bash", label: "Foreground bash >300s", unit: "count", target: 0 }` to `KPIS` (`scripts/ux-kpi.mjs:25-34`) and `docs/benchmarks/ux-kpis.md`.

## Non-Goals

- Forking or modifying `pi-patty-bg-tasks` in `node_modules`.
- Capping `run_in_background: true` or `bash_bg` job execution duration.
- Blocking legitimate short `until` readiness polls that finish within the 300 s ceiling.

## Acceptance Criteria

- [x] AC-1 [local]: Foreground `bash` with `timeout: 4200` forwards `timeout: 300` to upstream `execute`. — proof: `pnpm vitest run tests/cli/background.spec.ts` — Evidence: Adapter regression initially forwarded 4200, then forwarded 300. Focused background/bootstrap suites passed (71 tests across three files).
- [x] AC-2 [local]: Millisecond-scale `timeout: 2400000` normalizes to seconds on both foreground `bash` (clamped to `300`) and `execute` (`2400`) without 32-bit timer overflow. — proof: `pnpm vitest run tests/cli/background.spec.ts tests/cli-bootstrap.spec.ts` — Evidence: Foreground 2,400,000 forwarded as 300 and execute forwarded 2400. Execute also clamps at 2,147,483. Red reproduced both unnormalized values before the fix.
- [x] AC-3 [local]: `bash` with `run_in_background: true` passes `params` through without foreground timeout clamping. — proof: `pnpm vitest run tests/cli/background.spec.ts` — Evidence: Explicit background arguments passed through unchanged, including 2,400,000. Upstream starts the job before consulting the foreground timer.
- [x] AC-4 [local]: `loadSources` skips non-directory entries such as `.pi-subagents-fork-cleanup` under `sessions/` and computes `long_fg_bash`. — proof: `pnpm vitest run tests/ux-kpi.test.ts` — Evidence: Fixture reproduced ENOTDIR and missing KPI before the fix. Both regressions passed with the KPI suite (10 tests).
- [x] AC-5 [local]: `pnpm kpi` exits 0 against live `~/.pi/agent/sessions/` and prints the `long_fg_bash` row. — proof: `pnpm kpi` — Evidence: Live pnpm kpi exited 0 and printed Foreground bash >300s with 9,226 historical calls in the 30-day window.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Foreground `bash` timeout clamp | `extensions/background/index.ts:17` → `backgroundTasksAdapter` (`src/cli/background.ts:135`) → `bash.execute` | Wraps upstream `bash.execute` beside `reportEmptyOutput` | AC-1, AC-2, AC-3 |
| Gated `execute` overflow guard | `registerBaselineTools` (`src/core/tools.ts:89`) → `boundedCommand` (`src/core/tools.ts:45-54`) | Extends existing `named ?? seconds` wrapper | AC-2 |
| KPI scanner & `long_fg_bash` row | `pnpm kpi` → `loadSources` (`scripts/ux-kpi.mjs:250-267`) → `KPIS` (`scripts/ux-kpi.mjs:25-34`) | Replaces raw `readdirSync` string iteration with `withFileTypes: true` directory check | AC-4, AC-5 |

## Execution Phases

#### Phase 1: Clamp foreground `bash` and normalize millisecond timeouts
**Status:** DONE
**Files:** `src/cli/background.ts` (`boundForegroundTimeout`, updated `promptGuidelines`), `src/core/tools.ts` (`boundedCommand`), `tests/cli/background.spec.ts`, `tests/cli-bootstrap.spec.ts`
**Implementation:** Write failing unit tests in `tests/cli/background.spec.ts` for `timeout: 4200` clamping, `timeout: 2400000` millisecond normalization, `run_in_background: true` pass-through, and clamped auto-background note appending. Implement `normalizeTimeoutSeconds` + `boundForegroundTimeout` in `src/cli/background.ts` and compose it at line 135; apply millisecond normalization and `<= 2_147_483` cap in `src/core/tools.ts:45-54`.
- [x] Phase 1 outcome verified (foreground `bash` clamped to 300 s, millisecond timeouts normalized, `run_in_background` untouched) — proof: `pnpm vitest run tests/cli/background.spec.ts` — covers AC-1, AC-2, AC-3.

#### Phase 2: Fix `pnpm kpi` `ENOTDIR` crash and track `long_fg_bash`
**Status:** DONE
**Files:** `scripts/ux-kpi.mjs`, `tests/ux-kpi.test.ts`, `docs/benchmarks/ux-kpis.md`
**Implementation:** Write a failing test in `tests/ux-kpi.test.ts` placing a regular file inside a fixture `sessions/` directory and asserting `loadSources` skips it while counting foreground `bash` calls with `timeout > 300` in `long_fg_bash`. Update `scripts/ux-kpi.mjs` (`KPIS`, `sessionCalls`, `kpiValue`, `loadSources`) and add the row to `docs/benchmarks/ux-kpis.md`.
- [x] Phase 2 outcome verified (`loadSources` skips non-directories, `pnpm kpi` runs cleanly on live `~/.pi/agent/sessions/`) — proof: `pnpm vitest run tests/ux-kpi.test.ts && pnpm kpi` — covers AC-4, AC-5.

#### Phase 3: Regression verification
**Status:** DONE
**Files:** none
**Implementation:** Build extensions and run the full test, typecheck, and lint gates.
- [x] Phase 3 outcome verified (no regressions across test, typecheck, lint, or build) — proof: `pnpm build && pnpm test && pnpm typecheck && pnpm lint` — covers AC-1 to AC-5.

## Verification

GitHub Actions run 47016899688 passed pnpm build, pnpm typecheck, pnpm lint, and pnpm test at 3704190. Locally, the full suite reproduced 34 failures also present on main. Three additional failures in CLI trust and LSP passed when those suites were rerun separately (8/8).

Opus 5.5 high flagged the zero timeout, the blocked-sleep message, the test fixture for timeout advice, and the KPI units. Four new assertions failed before the changes. The three affected suites then passed 79 tests. The live KPI covers a rolling 30-day scan across all session directories. Its count is distinct from F1’s selected 18-day sample. A separate scan found 9,226 distinct qualifying tool-call IDs in that rolling window.

The integrated implementation at `a32add1` passed `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The full suite passed 1,298 tests with 12 skipped. [GitHub Actions run 47019924518](https://github.com/jonit-dev/lean-pi/actions/runs/47019924518)
