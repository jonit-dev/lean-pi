# PRD-060 — A new user turn keeps the prompt cache

**Status:** NOT STARTED
**Priority:** P1 — AC-1 to AC-5 are open; 165 of 713 user turns (23%) re-send the full conversation uncached, which costs 10.3% of the spend and doubles the first-reply time on those turns.
**Complexity:** 1 (LOW); risk override: none. The change moves turn-specific text inside the request. It does not change what the model is told.
**Owner:** Joao
**Depends on:** None

Complexity factors: 3 implementation files (1). No new module, no state machine, no schema, no external API.

## Context

Mined on 2026-11-14: 610 Pi session files in `~/.pi/agent/sessions` (724 MB, 2026-10-27 to 2026-11-14, `--tmp*` dirs skipped). 66,065 assistant messages, 77,375 tool calls, $90.98. 99.96% of the messages ran on `opencode-go/deepseek-v4.1-flash` (input $0.15/M, cache read $0.003/M, a 50x gap).

A "bust" is a request whose `cacheRead` is under half of the previous request's context, with a previous context over 20,000 tokens.

| Request kind | Gap to previous reply | Requests | Busts | Bust rate | Tokens re-sent uncached |
|---|---|---|---|---|---|
| Tool loop | < 5 min | 62,205 | 41 | 0.1% | 8.4M |
| Tool loop | 5 min to 1 h | 605 | 22 | 3.6% | 6.5M |
| **First request of a user turn** | < 5 min | 594 | 107 | **18.0%** | 44.5M |
| **First request of a user turn** | 5 min to 1 h | 118 | 65 | **55.1%** | 19.4M |

The provider cache survives a 1 h gap (3.6% busts in the tool loop). The user-turn boundary is what breaks it.

- ❌ Cost: 63.9M tokens at the $0.147/M gap = **$9.39, 10.3% of the 18-day spend**.
- ❌ Speed: the first request of a user turn takes p50 20.4 s / p90 79.5 s when it busts (n=238), against 10.2 s / 29.2 s when it is cached (n=550). Above 200k context the p90 is 92.1 s against 21.1 s.
- ⚠️ Errors: 89 of the 103 provider capacity errors (`prefill_cap_refused`, `ttft_admission_refused`) hit the first request of a user turn. The link to uncached prefill is a hypothesis, unverified.

### Root cause 1 (verified in code): the turn-specific layers sit before the conversation

`runLanes` (`src/commands/session.ts:223`) assembles STATIC + SEMI-STABLE + VOLATILE and stores the whole text with `setActivePrefix`. `installExecutorPrefix` (`src/index.ts:306`) prepends that text to the head of every request, ahead of Pi's system prompt and the full message history.

- SEMI-STABLE holds the selected skills and the task contract (`src/context/prompt.ts:93-98`).
- VOLATILE holds the working state: goal, files touched, current failure, verification, attempts, unresolved (`src/context/working-state.ts`). The todo list follows it (`src/todo/render.ts:83`).

When one of these changes between two user turns, every byte after the STATIC layer is new to the cache. That is the whole conversation.

Evidence:

- After 82 of the 165 user-turn busts under 1 h, `cacheRead` is 2,048 or 4,096 tokens (26.4M tokens re-sent, $3.88). The STATIC ceiling is `PREFIX_MAX_BYTES = 8192` bytes (`src/core/instructions/prefix.ts:15`), about 2,048 tokens. The cache matched STATIC and nothing after it.
- Joined with `telemetry.jsonl` (289 consecutive turn pairs): when the route or the disclosed skills changed, 23 of 27 turns bust (85%).
- Inside a turn the prefix is set once, and the tool loop busts 0.1%.
- `tests/context-prompt.test.ts` AC-6 proves the STATIC + SEMI-STABLE bytes are stable for equal inputs. No test covers the bytes that follow them in a real request.

ROADMAP §22 says "Dynamic information SHOULD appear as late as possible". The code places it late inside the prefix, but the prefix itself is first in the request.

### Root cause 2 (not attributed): 83 busts read 0 cached tokens

In 83 user-turn busts (35.7M tokens, $5.25) `cacheRead` is 0, so the request differs from the first token. 53 of the 83 fall on 2026-11-07 to 2026-11-09, the days of releases v0.1.20 to v0.1.22. Candidates: the STATIC text or a tool description changed under a resumed session (the operator runs the linked checkout), or the active tool list changed (`src/commands/turn-lanes.ts:172` replaces the `mcp__*` set on every user turn). Session files do not record the request bytes, so this PRD adds the instrument and reports the split. A fix for this class is a later PRD.

## Solution

```mermaid
flowchart LR
  subgraph Today
    A1[STATIC] --> A2[skills + contract + working state + todo] --> A3[Pi system prompt] --> A4[history] --> A5[new user message]
  end
  subgraph Target
    B1[STATIC] --> B3[Pi system prompt] --> B4[history] --> B5[new user message] --> B6[turn context message]
  end
```

1. The head of the request carries the STATIC layer only. `runLanes` calls `setActivePrefix(assembled.prefix)`.
2. The SEMI-STABLE and VOLATILE text (skills, contract, working state, todo) becomes one hidden turn-context message. `before_agent_start` already returns a `message` for the PRD offer (`src/index.ts:1121`). Reuse that path with `display: false` — the PRD offer's message is `display: true` (`src/index.ts:1121`) and the turn context must stay hidden. When the PRD offer and a changed turn context fall on the same turn, the two texts go out as one hidden message — the event takes a single `message` (`pi-coding-agent` `types.d.ts:1145`). The message is part of the session, so later requests keep it in place and the history stays append-only. One path needs its own delivery: `runTurn` sets `turnInFlight` (`src/commands/session.ts:320`) and the one `before_agent_start` handler returns early on that flag (`src/index.ts:966`), so the hook cannot carry the message for the bench and telemetry turns that go through `runTurn` (`src/bench/adapters.ts:234`, `src/telemetry/emit.ts:183`). Send the same text there by prepending it to the prompt at `session.ts:342`, from one helper both paths call.
3. Emit the turn-context message only when its text differs from the last one emitted in this session. An unchanged context adds no tokens.
4. No lane sets `context.prefix` today: `src/commands/session.ts:242` is the only writer, inside this function. Keep the branch for a lane that later will, and say in the PR that none does.
5. `scripts/ux-kpi.mjs` gains one KPI: the bust rate on the first request of a user turn under 1 h. It prints the split by `cacheRead` class (0, STATIC only, other), so root cause 2 has a number.
6. Update ROADMAP §22 to state that the turn-specific layers follow the conversation.

Risks:

- The model reads the contract and skills from a message, not from the system prompt. AC-4 checks that a disclosed skill still changes the answer.
- The turn-context message stays in the history. Its size is bounded: working state 3,000 bytes (`WORKING_STATE_MAX_BYTES`), the todo budget, and the skill bodies (5 of 512 recent turns disclosed a skill).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| STATIC-only request head | `before_provider_request` → `installExecutorPrefix` (`src/index.ts:306`) reads `getActivePrefix()` | `setActivePrefix(context.prefix)` at `src/commands/session.ts:244` now stores the STATIC layer; the full assembled text no longer heads the request | AC-1, AC-2 |
| Turn-context message | `before_agent_start` return value (`src/index.ts:1121-1123`) | New consumer of `assembled.layers.semiStable` / `.volatile` and `withTodo` | AC-1, AC-3, AC-4 |
| Bust KPI | `pnpm kpi` → `scripts/ux-kpi.mjs` | New row in `KPIS` and in `docs/benchmarks/ux-kpis.md` | AC-5 |

## Execution Phases

#### Phase 1: Measure the bust rate
**Status:** NOT STARTED
**Files:** `scripts/ux-kpi.mjs` (KPI and split), `tests/ux-kpi.test.ts`, `docs/benchmarks/ux-kpis.md`
**Implementation:** For each session file, take the first non-error assistant message after each user message. Compare its `usage.cacheRead` with the previous assistant message's `input + cacheRead`. Count a bust under the rule in Context. Classify `cacheRead` as 0, at most 4,608 (STATIC only), or other. Target: at most 5% under 1 h.
**Verification:** `pnpm vitest run tests/ux-kpi.test.ts` and `pnpm kpi` — AC-5. The unit test runs on `mkdtempSync` fixtures like the rest of `tests/ux-kpi.test.ts`; a KPI test must not read this machine's `~/.pi` sessions, which get pruned. `loadSources` reads every directory under `~/.pi/agent/sessions` and skips none (`scripts/ux-kpi.mjs:257-259`), while the Context table was mined with the `--tmp*` directories skipped (50 of 138 directories today). So the KPI's first number will not equal that table: record it as the reference instead of chasing a match. `corepack pnpm kpi` reads a rolling 30-day window with no end-date flag (`scripts/ux-kpi.mjs:194,278`).

- [ ] AC-5 [local]: `pnpm kpi` prints the user-turn bust rate and its `cacheRead` split from session files. Baseline for 2026-10-27 to 2026-11-14, mined with `--tmp*` skipped: 18.0% under 5 min, 55.1% from 5 min to 1 h. The first `corepack pnpm kpi` run is the reference the later change is measured against. proof: `pnpm kpi` output plus a unit test in `tests/ux-kpi.test.ts` — Evidence: pending.

#### Phase 2: Move the turn context behind the conversation
**Status:** NOT STARTED
**Files:** `src/commands/session.ts` (`runLanes`: prefix = STATIC, expose the turn-context text; `runTurn`: the same text goes onto the prompt), `src/index.ts` (`before_agent_start`: return the message when the text changed), one new test file under `tests/`, `docs/PRDs/v1/ROADMAP.md` §22
**Implementation:** Write the failing test first: drive two turns through the registered hooks with a fake provider payload and compare bytes. Keep the dedupe key in the session, not in module memory — read the last turn-context message from the session branch inside the handler; every `--session-id` turn of a live proof is a new process, so memory would reset each turn and every turn would re-emit. Do not edit `src/core/instructions/` (vendored).
**Verification:** the new test red then green — AC-1, AC-2, AC-3, AC-8. Then the skill-disclosure tests — AC-4.

- [ ] AC-1 [local]: Two user turns in one session with a different contract, working state, todo list produce requests where turn 2 starts with the exact bytes of turn 1's last request (system text plus all earlier messages). proof: new test in `tests/` through the `before_provider_request` hook, red before / green after — Evidence: pending.
- [ ] AC-2 [local]: The head of every request equals the STATIC layer — `buildStaticPrefix(config)` followed by `TOOL_PROTOCOL`, which is what `assemble()` returns as `prefix` (`src/context/prompt.ts:87,111`) — plus Pi's system prompt, with no contract, skill, working-state or todo text. proof: same test file — Evidence: pending.
- [ ] AC-3 [local]: An unchanged turn context adds no message on the next user turn, including across a resumed `--session-id` turn, which is a new process. A changed one adds exactly one. proof: same test file — Evidence: pending.
- [ ] AC-4 [local]: A turn with a disclosed skill still follows that skill. proof: the existing skill-disclosure tests plus one live run through the worktree build (`node bin/leanpi.js --session-id <uuid> -p … </dev/null`) that names a bundled skill — Evidence: pending.
- [ ] AC-8 [local]: A turn built through `runTurn` — the bench and telemetry path, where `before_agent_start` returns early — carries the same turn-context text, contract, skills, working state and todo, as a turn that goes through the hook. proof: case in the same test file that drives `runTurn` with a stub session and asserts the prompt text, red before / green after — Evidence: pending.

#### Phase 3: Prove it live
**Status:** NOT STARTED
**Files:** none (evidence only)
**Implementation:** Run one three-turn session on `opencode-go/deepseek-v4.1-flash` through the worktree build: `corepack pnpm build`, then `node bin/leanpi.js --session-id <uuid> -p … </dev/null` for each of the three turns. Not through `link:bin`, which re-points the shared `~/.local/bin/leanpi` at the worktree. Read a large file in turn 1 to pass 20,000 tokens. Add a todo in turn 2.
**Verification:** `usage.cacheRead` of the first request of turns 2 and 3 — AC-6. Then `pnpm test && pnpm typecheck && pnpm lint` — AC-7.

- [ ] AC-6 [local]: In a live session of three user turns, with a todo change between turns plus a context over 20,000 tokens, the first request of each later turn reads at least 90% of the previous context from the cache. proof: `usage.cacheRead` in the session file of that run — Evidence: pending.
- [ ] AC-7 [local]: No regression. proof: `pnpm test`, `pnpm typecheck`, `pnpm lint` exit 0 — Evidence: pending.
