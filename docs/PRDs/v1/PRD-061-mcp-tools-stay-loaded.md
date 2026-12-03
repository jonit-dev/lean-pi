# PRD-061 — A loaded MCP tool stays callable

**Status:** NOT STARTED
**Priority:** P1 — AC-1 to AC-4 are open; 12 of the 20 MCP call failures in real sessions are a tool the model loaded and LeanPi then removed.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None

Complexity factors: 7 implementation files (1). No new module, no new schema — one field on an existing interface — no external API.

## Context

Mined on 2026-11-14 from 610 session files (2026-10-27 to 2026-11-14): 149 `mcp__*` calls, 20 errors (13.4%). 36 `mcp_request` calls, 30 answered `<tool> is now callable`.

| # | Finding | Evidence | Root cause (code read, file:line) |
|---|---|---|---|
| F1 | ❌ A tool loaded with `mcp_request` is gone on the next user turn | 12 of 20 errors are `Tool … not found`. `evaluate_script` was loaded 7 times. | On every user turn the tool-surface lane replaces the whole `mcp__*` set with the turn's new pick (`src/commands/turn-lanes.ts:172`, `src/mcp/tools.ts:106-108`). Tools admitted by `mcp_request` in an earlier turn are not part of that pick. |
| F2 | ❌ Two `mcp_request` calls in one message keep only one tool | 1 message with 2 calls in the window. | Each call reads `deps.surface.live()` before the other applies (`src/mcp/tools.ts:175`), then `apply` overwrites the set (`src/mcp/tools.ts:183`). |
| F3 | ⚠️ Every MCP call has a fixed 20 s limit | 3 errors: `the MCP server did not answer within 20000ms`, all on `evaluate_script`. | The limit is a constant (`src/mcp/client.ts:25,175`). `registerMcpCommand` passes no `timeoutMs` (`src/mcp/command.ts:56-62`). The abort signal does not reach `pool.callTool` (`src/mcp/tools.ts:48-55`), so Esc does not stop a call. |
| F4 | ⚠️ A stdio server that exits stays "connected" | No session shows it. Code only. | On exit only the channel fails (`src/mcp/client.ts:264-265`). The dead handle stays in `connections` (`src/mcp/client.ts:441`), so each later call fails at once. |

F1 also costs cache — unverified. Pi 1.5.0 rebuilds the tool loadout per request and appends a system-prompt diff section when the tool list moved (`pi-coding-agent` 1.5.0 `agent-session.js:1341-1347`, `_preparePromptAndToolLoadout`); whether that diff costs the provider cache is unverified, so PRD-060's instrument is what would prove it. A tool set that changes on each user turn is one candidate for the 83 full cache misses in PRD-060.

Checked and kept out of scope:

- ✅ No MCP schema text is in the system prompt. The `mcp schemas:` block in `src/context/prompt.ts:97` has no caller that passes `mcps`. It is dead code. Mentioned, not deleted.
- ⚠️ 3 validation errors are wrong argument names from the model (`script` / `expression`). The schema is already in the tool definition.
- ⚠️ Each turn parses `~/.claude.json` (303 KB) and the schema cache (245 KB) again (`src/mcp/catalog.ts:317-320`). The time is not measured. No box without a number.

## Solution

```mermaid
flowchart LR
  U[user turn N+1] --> P[compiler pick for this turn]
  L[tools loaded by mcp_request in this session] --> M[merge, then cap]
  P --> M
  M --> S[setActiveTools]
  R1[mcp_request A] --> Q[apply against the live set, one at a time]
  R2[mcp_request B] --> Q
```

1. The surface keeps the tools that `mcp_request` admitted in this session. The per-turn step merges them with the turn's pick, then applies the `mcp.maxTools` cap. Requested tools win over picked tools when the cap cuts. The oldest requested tool goes first.
2. `mcp_request` computes its admission against the live set at apply time, in call order. Two calls in one message give two tools.
3. `mcp.timeoutMs` in the config sets the call limit, default 20,000. The tool's abort signal reaches the pending request.
4. When a stdio server exits, drop its handle. The next call starts the server once more. A second failure returns the error.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Requested tools persist | Per-turn tool-surface lane (`src/commands/turn-lanes.ts:172`) → `surface.apply` (`src/mcp/tools.ts:115`) | The replace-all step becomes merge-then-cap | AC-1, AC-2, AC-6 |
| Ordered admission | `mcp_request.execute` (`src/mcp/tools.ts:168`) | Reads the live set at apply time | AC-3 |
| Call limit and abort | `pool.callTool` (`src/mcp/client.ts:470`) from `src/mcp/tools.ts:48` | The constant becomes the default of `mcp.timeoutMs` | AC-4 |
| Restart after exit | Exit handler `src/mcp/client.ts:265` | The handle is dropped from `connections` | AC-5 |

## Execution Phases

#### Phase 1: Requested tools persist, in order
**Status:** SUPERSEDED BY PRD-069

PRD-069 keeps the MCP surface fixed at startup. `mcp_request` returns schemas inline, and `mcp_call` invokes the tool in the current or a later turn. The call limit, abort, and restart work remains in Phase 2.
**Files:** `src/mcp/tools.ts` (surface keeps the requested set, merge, ordered apply), `src/mcp/select.ts` (eviction order), `tests/mcp/execution.spec.ts`
**Implementation:** Write the failing tests first. Keep one list of requested tools in the surface. Serialize `mcp_request` admissions with one promise chain.
**Verification:** `pnpm vitest run tests/mcp` — AC-1, AC-2, AC-3.

- [ ] AC-1 [local]: A tool admitted by `mcp_request` in user turn 1 is in the active tool list in user turn 2, when the turn-2 pick does not contain it. proof: new test in `tests/mcp/execution.spec.ts` through the turn lane and `mcp_request`, red before / green after — Evidence: pending.
- [ ] AC-2 [local]: With `mcp.maxTools` reached, a new `mcp_request` evicts a compiler-picked tool before a requested tool. proof: same file — Evidence: pending.
- [ ] AC-3 [local]: Two `mcp_request` calls that run at the same time leave both tools callable. proof: same file, red before / green after — Evidence: pending.

#### Phase 2: Call limit, abort and restart
**Status:** NOT STARTED
**Files:** `src/mcp/client.ts`, `src/mcp/tools.ts` (thread the abort signal from `execute`), `src/mcp/command.ts` (pass `timeoutMs`), `src/core/config.ts` (`mcp.timeoutMs`), `src/core/types.ts` (`McpConfig.timeoutMs`, `src/core/types.ts:232-235`), `src/mcp/catalog.ts` (read the key in `mcpConfigOf`), `docs/PRDs/v1/ROADMAP.md` (the FR line), `tests/mcp/client.test.ts`
**Implementation:** Read `mcp.timeoutMs` next to `mcp.maxTools` in `mcpConfigOf` (`src/mcp/catalog.ts:118`; `:106` is the `DEFAULT_MAX_TOOLS` constant). Pass the signal from `execute` to the request. On process exit, delete the connection entry. Add the FR line for the configurable call limit (`src/CLAUDE.md:5`): `mcp.timeoutMs` is new behavior.
**Verification:** `pnpm vitest run tests/mcp/client.test.ts` — AC-4, AC-5.

- [ ] AC-4 [local]: `mcp.timeoutMs: 60000` lets a 30 s tool call succeed, and an aborted call returns before the limit. proof: `tests/mcp/client.test.ts` with the existing fake server and fake timers — a 30 s call under vitest's 5 s default timeout would flake — Evidence: pending.
- [ ] AC-5 [local]: After the stdio server process exits, the next tool call starts it again and succeeds. proof: `tests/mcp/client.test.ts`, red before / green after — Evidence: pending.

#### Phase 3: Prove it live
**Status:** NOT STARTED
**Files:** none (evidence only)
**Implementation:** Through the worktree build (`corepack pnpm build`, then `node bin/leanpi.js --session-id <uuid> -p … </dev/null` for both turns), run a two-turn session in a project with chrome-devtools configured. Not through `link:bin`, which re-points the shared `~/.local/bin/leanpi` at the worktree. Turn 1 loads and calls `evaluate_script`. Turn 2 calls it again.
**Verification:** the session file — AC-6. Then `pnpm test && pnpm typecheck && pnpm lint` — AC-7.

- [ ] AC-6 [local]: In one live session, `mcp__chrome-devtools__evaluate_script` loaded in user turn 1 runs in user turn 2 with no `mcp_request` between them. proof: the session file of that run shows the call with `isError: false` — Evidence: pending.
- [ ] AC-7 [local]: No regression. proof: `pnpm test`, `pnpm typecheck`, `pnpm lint` exit 0 — Evidence: pending.
