# PRD-062 — Subagent calls that run: async on Pi 1.5 and external agents

**Status:** NOT STARTED
**Priority:** P1 — AC-1 to AC-4 are open; every async subagent run fails on the shipped Pi 1.5.0, so no external agent (`claude-code`, `codex-exec`, `cursor-agent`) can run from LeanPi.
**Complexity:** 2 (LOW); risk override: none. The dependency upgrade spans 18 minor versions and LeanPi imports deep paths of that package (`src/subagents/agents.ts:43` reaches `src/agents/agents.js` inside `pi-subagents`), so Phase 1 runs the full subagent test folder.
**Owner:** Joao
**Depends on:** None

Complexity factors: 3 implementation files (1) + one external package upgrade (1).

## Context

Mined on 2026-11-14 from 610 parent session files (2026-10-27 to 2026-11-14): 307 `subagent` calls, 80 errors, about 26%. The files of running sessions grew between the two counts, so the rate is approximate. The child sessions cost little: 242 run files, $3.11.

| # | Errors | Message | Root cause (verified) |
|---|---|---|---|
| F1 | 21 | `Failed to start async run … does not provide @earendil-works/pi-agent-core/node, @earendil-works/chord, @earendil-works/chord/context` | `pi-subagents` is pinned at 0.70.1 (`package.json:79`). Its `resolveHostPeerAliases` treats only Pi `0.x` below 0.85 as a host without `chord` (`node_modules/pi-subagents/src/runs/background/runner-aliases.js:139-141`). The host is Pi 1.5.0, which ships no `chord`. First error 2026-10-28, latest 2026-11-14. The upstream changelog lists this exact message as fixed after 0.77. The newest release is 0.88.1 and needs Pi 1.2.0 or newer. A second cause sits under that version check: in 0.70.1 `HOST_PEER_ALIASES` lists `@earendil-works/pi-agent-core/node` without an `optional` flag (`runner-aliases.js:19`), and Pi 1.5.0's `pi-agent-core` exports only `.` and `./package.json`, so that specifier is unresolved regardless of the chord test. 0.88.1 marks it `optional: true` and skips an optional subpath the host does not declare (`runner-aliases.js:20,150-151`), so the upgrade resolves it — do not assert the alias is present, assert `missing` is empty. |
| F2 | 12 | `Agent 'claude-code' uses runner.type='external-cli' … does not support: model override` | The parent passed `model`. The routing hook leaves a call with a model alone (`src/subagents/route.ts:45`). |
| F3 | 11 | `… which currently supports async/background execution only` | The parent passed `async: false`, or omitted it. LeanPi writes `asyncByDefault: false` (`src/subagents/index.ts:122`), but the six external agents are async only. The tool description says "Async follows asyncByDefault (normally true)", which is false here. |
| F4 | 21 | 403 `Model access is disabled` (12), 402 `Insufficient account funds` (9) | The parent passed a metered model such as `opencode/claude-opus-5-5:high`. 114 of the calls carry an explicit `model`, so LeanPi's routing did not run for them. |
| F5 | 6 | `Workflow '<id>' has N live foreground children; steer a child` | The parent sent `action: "steer"` with the workflow id. |

F1 blocks F2 and F3: an external agent needs async, and async cannot start. `claude-code` and `claude-code-writer` were called 35 times in the window.

Checked and kept out of scope:

- ⚠️ F4: the account limits are not a code defect. A rule to rewrite a metered model to the subscription role changes PRD-049's routing contract. It needs its own decision.
- ⚠️ F5: 6 errors. The message already tells the model what to do.
- ✅ Fork context: `worker` and `oracle` hand the full parent transcript to the child. 25 forks in the window, $1.45 for their new messages. 7 of the 14 forks above 400k tokens read 0 cached tokens (14 s to 38 s first reply). Low volume, no box.
- ✅ Result size: 36 of 307 results exceed 20 KB, the average is 4.3 KB. Results of 32 KB or more already become an artifact (`src/core/config.ts:386`).

## Solution

```mermaid
flowchart LR
  C[subagent call] --> H{tool_call hook<br/>src/subagents/route.ts}
  H -->|native agent, no model| R[route model and effort, as today]
  H -->|external-cli agent| N[drop model, set async true, add a one-line note]
  N --> A[async runner on pi-subagents ≥ 0.88]
  A --> X[external CLI process]
```

1. Upgrade `pi-subagents` to the newest release that supports Pi 1.5.0 (0.88.1 on 2026-11-14). Fix the deep imports that moved.
2. In the routing hook, when `agentRunner` is not `native` and the agent is known: delete `input.model`, set `input.async = true`. Tell the operator with one `ctx.ui.notify` line, as the hook does for routed calls. Async children cannot see LeanPi's in-process providers (PRD-041), which is correct for an external CLI: it uses its own login.
3. `pnpm kpi` gains one row: the `subagent` tool error rate. Baseline about 26%, target at most 10%.

Risk: the upgrade can change the tool schema or the description. Pi then declares the tool again and a resumed session pays one cache miss. This is a one-time cost per session.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Async runner on Pi 1.5 | `subagent` tool (upstream, attached at `src/index.ts:1760` through `subagentsFactory`) → background runner | `pi-subagents` 0.70.1 → current release | AC-1, AC-2 |
| External-agent normalization | `tool_call` hook, `registerSubagentRouting` (`src/subagents/route.ts:35`) | The external branch at `route.ts:52` edits the input, where today it returns | AC-3, AC-4 |
| Subagent error KPI | `pnpm kpi` → `scripts/ux-kpi.mjs` | New row in `KPIS` and `docs/benchmarks/ux-kpis.md` | AC-5 |

## Execution Phases

#### Phase 1: Async starts on Pi 1.5
**Status:** NOT STARTED
**Files:** `package.json` and `pnpm-lock.yaml` (version), `src/subagents/agents.ts` (the deep import of `pi-subagents`; `src/subagents/index.ts:29` reaches into `pi-coding-agent` and is not the package under upgrade), `tests/subagents/` (alias test)
**Implementation:** Write the alias test first and see it fail at 0.70.1. Upgrade. Read the upstream changelog from 0.71 to the target for breaking changes to `globalConcurrencyLimit`, `asyncByDefault` and the paths LeanPi imports.
**Verification:** `pnpm vitest run tests/subagents tests/cli tests/wiring.spec.ts` — AC-2.

- [ ] AC-2 [local]: The package's peer alias resolution passes for the installed host. proof: new test in `tests/subagents/` that calls `resolveHostPeerAliases` with the installed Pi package root and expects an empty `missing` list — the `/node` specifier is optional on 0.88.1 and correctly absent from `aliases` on a host without that export — Evidence: pending.

#### Phase 2: External agents accept the call
**Status:** NOT STARTED
**Files:** `src/subagents/route.ts`, `tests/subagents/route.spec.ts`
**Implementation:** Move the `agentRunner` check ahead of the `input.model` / `input.async` early return, and ahead of the `routePins().model !== undefined` return at `route.ts:46`: under a `/model` pin the external branch must still normalize, or F2 and F3 stay alive for every pinned session. Keep the native path byte-identical.
**Verification:** `pnpm vitest run tests/subagents/route.spec.ts` — AC-3, AC-4.

- [ ] AC-3 [local]: A `subagent` call to an external-cli agent that carries `model` plus `async: false` reaches upstream with `async: true`, without `model`. proof: new case in `tests/subagents/route.spec.ts` through the registered `tool_call` hook, with and without a `/model` pin, red before / green after — Evidence: pending.
- [ ] AC-4 [local]: A call to a native agent is routed as before. proof: the existing `tests/subagents/route.spec.ts` cases pass unchanged — Evidence: pending.

#### Phase 3: KPI and live proof
**Status:** NOT STARTED
**Files:** `scripts/ux-kpi.mjs`, `tests/ux-kpi.test.ts`, `docs/benchmarks/ux-kpis.md`
**Implementation:** Count `toolResult` rows with `toolName: "subagent"` and their `isError` share. Put the new `KPIS` row after PRD-060's, in all three places (`scripts/ux-kpi.mjs:25`, `tests/ux-kpi.test.ts`, `docs/benchmarks/ux-kpis.md`) — this branch is cut from PRD-061's, which carries PRD-060's row. Then run the live session through the worktree build (`corepack pnpm build`, then `node bin/leanpi.js --session-id <uuid> -p … </dev/null`), not `link:bin`, which re-points the shared `~/.local/bin/leanpi` at the worktree.
**Verification:** `pnpm kpi` — AC-5. The live session file — AC-1. Then `pnpm test && pnpm typecheck && pnpm lint` — AC-6.

- [ ] AC-5 [local]: `pnpm kpi` prints the `subagent` error rate from session files. proof: `pnpm kpi` output plus a unit test in `tests/ux-kpi.test.ts` — Evidence: pending.
- [ ] AC-1 [local]: On the shipped Pi version, an async subagent run starts and returns its result. proof: one live session through the worktree build that calls `subagent` with `agent: "claude-code"`; the session file shows the result with `isError: false`. The async child can outlive its `-p` turn, so read the later `--session-id` turn for the completion and state in the Evidence which row was counted — Evidence: pending.
- [ ] AC-6 [local]: No regression. proof: `pnpm test`, `pnpm typecheck`, `pnpm lint` exit 0 — Evidence: pending.
