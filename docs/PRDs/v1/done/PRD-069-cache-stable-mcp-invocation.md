# PRD-069: Cache-Stable MCP Discovery and Invocation

**Status:** DONE — 2026-12-02. All acceptance criteria and phases verified.
**Priority:** P0 — mid-loop `mcp_request` tool-list mutations caused 73 / 171 tool-loop cache busts (15.22M uncached tokens, +$2.24) plus 40 unloaded-tool errors.
**Complexity:** 2 (MEDIUM); risk override: none.
**Owner:** Joao
**Depends on:** Complement to PRD-061 Phase 2 (supersedes PRD-061 Phase 1 active-tool mutation)

## Problem

Dynamic MCP tool surface mutation is the largest mid-loop prompt-cache killer in `lean-pi` sessions (`2026-11-14` through `2026-12-02`, 257 non-tmp sessions):

- `73 / 171` mid-loop prompt-cache busts occurred immediately after `mcp_request` mutated Pi's active tool list, re-sending `15.22M` uncached input tokens (`+$2.24` wasted at `$0.147/M` uncached). Single-session trace `2026-11-14T20-55-59-794Z_01a1dbd8-7a32-7747-9b8c-fd965dd1c542.jsonl` shows repeated cache busts at L70, L77, L100, L350, L355, L364, L377, L384, L393, L474, L481, L490, and L502.
- Another `40` MCP calls failed with `Tool not found (unloaded)` when turns referenced `mcp__*` names not currently admitted into active tools.
- Root cause: `mcpRequestDefinition` (`src/mcp/tools.ts:149-205`, line `:193`) calls `deps.surface.apply(admission.tools, deps.surface.mode())`, which calls `host.setActiveTools(next)` (`src/mcp/tools.ts:108`), and `toolSurfaceLane` (`src/commands/turn-lanes.ts:165-175`, line `:172`) also calls `surface.apply(...)` per user turn. Mutating the serialized tool array mid-session invalidates the Anthropic/DeepSeek KV prefix cache.
- Relationship to `PRD-061`: `docs/PRDs/v1/PRD-061-mcp-tools-stay-loaded.md:22` noted that `setActiveTools` cache cost was unverified. Session telemetry confirms dynamic `setActiveTools` causes direct cache misses. `PRD-069` supersedes `PRD-061` Phase 1's active-tool mutation model while keeping `PRD-061` Phase 2's timeout, abort, and server-restart fixes complementary.

## Solution

Keep the session’s MCP tool definitions immutable after startup. `mcp_request` returns the full schema inline, including above the artifact compaction threshold. `mcp_call` validates the dispatch envelope and uses the current catalog and the existing permission guard. With JEV disabled, a bounded set of eligible direct MCP tools stays active from startup. The LSP group still follows the turn’s LSP mode.

```mermaid
flowchart LR
  Init["Session Init (src/index.ts)"] -->|"Registers immutable tool list"| Tools["Startup Tools + mcp_request + mcp_call"]
  Model["Model Turn"] -->|"1. Discover schema"| Req["mcp_request({ query: server/tool })"]
  Req -->|"Returns schemas inline (no setActiveTools)"| Cache1["Prompt Cache Prefix Preserved"]
  Model -->|"2. Invoke tool"| Call["mcp_call({ server, tool, arguments })"]
  Call -->|"Permission check: src/permissions/rules.ts (mcp scope)"| Exec["MCP Server Dispatch"]
  Exec -->|"Zero active-tool mutation"| Cache2["Prompt Cache Prefix Preserved"]
```

1. **Register static `mcp_call` tool:** Add `MCP_CALL_TOOL_NAME = "mcp_call"` in `src/mcp/tools.ts` and register it once at session init (`src/index.ts:1502-1504`, `:1907-1928`) accepting `{ server, tool, arguments }`. Dispatch validated calls through the existing MCP client manager without adding or removing `mcp__*` tool definitions from `setActiveToolsByName`.
2. **Return discovery schemas inline:** `mcp_request` returns `{ server, tool, description, inputSchema }` as tool output. The output passes through credential redaction and stays inline above the artifact threshold. The turn lane only updates the LSP group.
3. **Preserve strict permission scoping for `mcp_call`:** Update `classifyScopes` (`src/permissions/rules.ts:567-570`) using `mcpTargetOf` (`:330-348`, which already parses `server`/`serverName` and `tool`/`toolName`) so any `mcp_call` invocation — including malformed calls missing `server` or `tool` — always stays in `"mcp"` scope rather than falling through to `"shell"`.

## Acceptance Criteria

- [x] AC-1: Calling `mcp_request` returns full tool input schemas without triggering `host.setActiveTools`. proof: `pnpm vitest run tests/mcp/execution.spec.ts`
- [x] AC-2: Static `mcp_call` executes configured MCP tools through `{ server, tool, arguments }` across turns without mutating active tools. proof: `pnpm vitest run tests/mcp/execution.spec.ts`
- [x] AC-3: `toolSurfaceLane` keeps session active tools identical across consecutive user turns when MCP tools are requested. proof: the two-turn provider-request assertion in `tests/mcp/execution.spec.ts` and startup checks in `tests/wiring.spec.ts` and `tests/bootstrap.spec.ts`
- [x] AC-4: `classifyScopes` routes valid or malformed `mcp_call` inputs strictly to `"mcp"` scope without falling through to `"shell"`. proof: `pnpm vitest run tests/permissions/engine.spec.ts tests/permissions/guard.spec.ts`
- [x] AC-5: Two sequential turns invoking `mcp_request` followed by `mcp_call` keep serialized tool definitions byte-identical while full suite passes. proof: `pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Execution Phases

#### Phase 1: Schema-Only Discovery and `mcp_call` Tool (`[shared]`)
- Add `MCP_CALL_TOOL_NAME = "mcp_call"` and dispatcher in `src/mcp/tools.ts`, convert `mcpRequestDefinition` (`:149-205`) to return admitted schemas inline without mutating `host.setActiveTools` (`:108`), and update `tests/mcp/execution.spec.ts` (`red -> green`).
- [x] Phase 1 complete: `mcp_request` returns schemas without `setActiveTools` calls while `mcp_call` dispatches MCP calls cleanly. proof: `pnpm vitest run tests/mcp/execution.spec.ts`

#### Phase 2: Static Tool Registration and Turn-Lane Freeze (`[owner]`)
- Register `mcp_call` alongside `mcp_request` in `src/index.ts:1502-1504` (`:1907-1928`) so `setActiveToolsByName` runs once at startup, update `toolSurfaceLane` (`src/commands/turn-lanes.ts:165-175`, `:172`) not to add/remove `mcp__*` entries mid-session, and update startup tool-list assertions in `tests/wiring.spec.ts` (`:112`) and `tests/bootstrap.spec.ts` (`:118, 210`).
- [x] Phase 2 complete: multi-turn MCP discovery keeps serialized MCP tool definitions byte-identical across turns. proof: the two-turn provider-request assertion in `tests/mcp/execution.spec.ts` and the compiled extension registration in `tests/bootstrap.spec.ts`

#### Phase 3: Permission Scoping, Ledger Sync, and Suite Verification (`[local]`)
- Harden `classifyScopes` (`src/permissions/rules.ts:567-575`) so `mcp_call` always resolves to `"mcp"` scope even on partial inputs, register the FR in `docs/PRDs/v1/ROADMAP.md`, cross-note `PRD-061` Phase 1 supersession, and move to `docs/PRDs/v1/done/` once verified.
- [x] Phase 3 complete: permission rules keep malformed `mcp_call` in `mcp` scope while full test suite passes. proof: `pnpm vitest run tests/permissions/engine.spec.ts tests/permissions/guard.spec.ts && pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Integration Ledger

| Component / File | Lane | Owner | Notes |
| --- | --- | --- | --- |
| `src/mcp/tools.ts` (`mcpRequestDefinition`, `mcp_call`) | `[shared]` | MCP layer | Return schemas inline; add static `mcp_call` dispatcher; avoid `setActiveTools` |
| `src/index.ts` (`createLeanPiSession`, `:1502-1504`, `:1907-1928`) | `[owner]` | Session setup | Register static `mcp_call` once at startup |
| `src/commands/turn-lanes.ts` (`toolSurfaceLane`, `:165-175`) | `[owner]` | Turn lanes | Freeze tool surface across user turns |
| `src/permissions/rules.ts` (`mcpTargetOf`, `classifyScopes`) | `[local]` | Permissions | Guarantee `mcp_call` never falls through to `shell` scope |
| `docs/PRDs/v1/ROADMAP.md` & `PRD-061` | `[owner]` | PRD tracking | Register FR; note supersession of `PRD-061` Phase 1 active-tool mutation |

## Verification

- Red before implementation. A two-turn native session sent two distinct tool arrays, and four malformed calls resolved to `shell:mcp_call`. The direct-tool permissions test resolved the wrong capability when tool input included its own server and tool fields.
- The inline-schema test also failed above the artifact threshold until the output pipeline preserved the full discovery result. The redaction test caught a duplicate raw schema in the session transcript. Only the redaction-scoped content carries the schema.
- The final focused run passed 86 tests across MCP execution, router and client, permissions engine and guard, command surface, and bootstrap. The focused startup wiring assertion also passed. The full local wiring run reported two unrelated native routing failures in the compiled route and interactive model cases. Complete AC-5 against the integrated suite before moving this PRD to `done/`.

## Non-Goals

- Changing MCP transport timeouts or server restart recovery (owned by `PRD-061` Phase 2).
- Auto-loading arbitrary external `mcp__*` functions into every session's top-level tool schema array.

Opus 5.5 high identified unhandled setup rejection, provider schema compatibility, and missing coverage for bundled-server dispatch and artifact redaction. The routers register at startup and reuse one bounded discovery promise. JEV-enabled startup does not wait for remote schemas. JEV-disabled startup preserves its bounded direct tools. Wire-level tests compare the complete serialized tool definitions across turns. LSP may still change its own active tools when a turn selects another LSP mode.

Post-review focused verification passed 59 tests across MCP execution, selection, vendor projection, and permissions. The real bundled Playwright call was also rerun successfully on the integration checkout.

The integrated implementation at `a32add1` passed `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The full suite passed 1,298 tests with 12 skipped. [GitHub Actions run 47019924518](https://github.com/jonit-dev/lean-pi/actions/runs/47019924518)
