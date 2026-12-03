# PRD-071: Subagent Normalization, Idempotent Todos, and Search Hygiene

**Status:** DONE — 2026-12-02. All acceptance criteria and phases verified.
**Priority:** P2 — 36.9% subagent failure rate (36.4% even after pi-subagents 0.88.1), 9.7% todo_update error rate, and 4 `search` calls vs 5,930 `rg/grep` bash calls.
**Complexity:** 1 (LOW); risk override: none.
**Owner:** Joao
**Depends on:** None (complements PRD-062 external-cli subagent routing)

## Problem

Routine model tool calls in `lean-pi` suffer avoidable schema mismatches and poor built-in tool discovery (`2026-11-14` through `2026-12-02`, 257 non-tmp sessions):

- **Subagent dispatch errors (`36.9%` overall failure rate, `83 / 225` calls):** Even after upgrading to `pi-subagents 0.88.1` on Nov 25, `4 / 11` (`36.4%`) calls failed — all `4` from `Unknown agent:` (`explore`, `general`, `general-purpose`, `review`). Across the full window there were `11` `Unknown agent:` failures (`general`: `4`, `review`: `2`, `general-purpose`: `1`, `explore`: `1`, `plan`: `1`, `architecture-auditor`: `1`, `visual-judge`: `1`) and `23` `Unknown subagent model` failures (`anthropic/claude-opus-5-5:high`: `6`, `claude-cli/claude-opus-5-5:high`: `4`, `opencode-go/*` guesses: `6`, `codex/*`: `1`). Root cause: `registerSubagentRouting` (`src/subagents/route.ts:35-79`) returns early at `:45` whenever `input.model !== undefined` and performs no agent-name alias or provider-prefix normalization.
- **`todo_update` friction (`9.7%` error rate, `18 / 185` calls):** `9` errors came from passing 1-based numbers (`"1".."8"`) instead of letter slugs (`a..i`, `src/todo/state.ts:67-87`) and `4` errors came from marking an already-completed item `done` (`completeItem`, `src/todo/state.ts:148-164`, line `:151` returns `{ ok: false }`).
- **Massive `search` underuse (`4` calls vs `5,930` `rg/grep` and `7,466` file-read `bash` calls):** `createGrepToolDefinition` already defines `promptSnippet` (`"Search file contents for patterns (respects .gitignore)"`) with `guidelines: undefined`, while `baselineToolDefinitions` (`src/core/tools.ts:57-67`) only attaches `EDIT_PREFERENCE` to `edit` and the wrapped `bash` tool registered in `src/cli/background.ts:135` gives no guidance steering searches/reads toward `search` and `read`.

## Solution

Add forgiving input normalization at the subagent and todo boundaries, plus explicit `search`/`read` preference guidelines on baseline tools and wrapped `bash`.

```mermaid
flowchart TD
  Sub["subagent({ agent, model })"] --> Route["src/subagents/route.ts"]
  Route --> Alias["Map guessed agent names to configured agents"]
  Alias --> ModelN["Normalize provider prefixes even when model is set"]
  Todo["todo_update({ id, status })"] --> Find["src/todo/state.ts findItem()"]
  Find --> Num["Accept 1-based numeric string fallback ('1' -> slugAt(0))"]
  Num --> Idem["completeItem(): idempotent ok when already done"]
  Surf["Tool Guidelines"] --> Tools["src/core/tools.ts + src/cli/background.ts:135"]
  Tools --> Guide["Add SEARCH/READ_PREFERENCE on search, read, wrapped bash"]
```

1. **Subagent name & model normalization (`src/subagents/route.ts:35-79`):** Remove the unconditional early return at `:45` when `input.model` is present. Map common guessed agent aliases (`general`, `general-purpose`, `review`, `explore`, `plan`) to matching configured agents when an exact match is absent, for synchronous children, normalize misspelled provider prefixes (`anthropic/*`, `claude-cli/*`, `opencode-go/*`, `codex/*`) against configured roles (`leanpi.config.yaml`), and return valid options clearly if unmapped.
2. **Numeric fallback & idempotent completion in todo state (`src/todo/state.ts:67-87, 148-164`, `src/todo/tool.ts:88-106`):** Update `findItem` to resolve positive 1-based integer strings via `slugAt(n - 1)` when no literal ID matches, and make `completeItem` (`:151`) return `{ ok: true, ... }` (idempotent no-op) when re-marking an already `done` item `"done"`.
3. **Tool preference guidelines (`src/core/tools.ts:57-67`, `src/cli/background.ts:135`):** Add `SEARCH_PREFERENCE` and `READ_PREFERENCE` guidelines to `baselineToolDefinitions` (`search`, `read`) plus a short tool-selection guideline on wrapped `bash` steering file inspection and content search to `read`/`search`, registering behavioral notes in `docs/PRDs/v1/ROADMAP.md`.

## Acceptance Criteria

- [x] AC-1: `registerSubagentRouting` maps `general`, `general-purpose`, `review`, `explore`, and `plan` aliases to valid configured agents without `Unknown agent:` errors. proof: `pnpm vitest run tests/subagents/route.spec.ts`
- [x] AC-2: Guessed `input.model` strings (`anthropic/*`, `claude-cli/*`, `opencode-go/*`, `codex/*`) normalize to configured LeanPi models instead of hitting `:45` early return. proof: `pnpm vitest run tests/subagents/route.spec.ts`
- [x] AC-3: `findItem` resolves `"1"` through `slugAt(0)` while `completeItem` returns `ok: true` when re-marking a completed item done. proof: `pnpm vitest run tests/todo/state.spec.ts`
- [x] AC-4: Baseline `search`, `read`, plus wrapped `bash` carry non-empty preference guidelines without breaking existing prompt snapshots. proof: `pnpm vitest run tests/cli/background.spec.ts tests/cli-bootstrap.spec.ts`
- [x] AC-5: All subagent, todo, and tool-surface changes pass project unit suites, typecheck, plus lint cleanly. proof: `pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Execution Phases

#### Phase 1: Subagent Alias and Model Normalization (`[local]`)
- Refactor `src/subagents/route.ts:35-79` to resolve common guessed agent names (`general`, `general-purpose`, `review`, `explore`, `plan`) and normalize explicit `input.model` provider prefixes (`:45`) against configured LeanPi roles/models before dispatch.
- [x] Phase 1 complete: subagent routing tests pass for alias resolution plus model-prefix normalization. proof: `pnpm vitest run tests/subagents/route.spec.ts`

#### Phase 2: Todo Numeric Lookup and Idempotent Completion (`[local]`)
- Update `findItem` (`src/todo/state.ts:85-87`) with 1-based numeric string fallback via `slugAt`, make `completeItem` (`src/todo/state.ts:148-164`) idempotent when already `done`, and check tool descriptions in `src/todo/tool.ts:88-106`.
- [x] Phase 2 complete: numeric index lookups plus repeat `done` calls succeed in todo tests. proof: `pnpm vitest run tests/todo/state.spec.ts`

#### Phase 3: Tool Preference Guidelines and Verification (`[shared]`)
- Attach `SEARCH_PREFERENCE` plus `READ_PREFERENCE` in `src/core/tools.ts:57-67` alongside `EDIT_PREFERENCE`, add the corresponding guidance to wrapped `bash` (`src/cli/background.ts:135`), update `docs/PRDs/v1/ROADMAP.md`, and archive this PRD once verified.
- [x] Phase 3 complete: baseline `search`, `read`, plus wrapped `bash` pass tool guidelines checks alongside green suite validation. proof: `pnpm vitest run tests/cli/background.spec.ts tests/cli-bootstrap.spec.ts && pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Integration Ledger

| Component / File | Lane | Owner | Notes |
| --- | --- | --- | --- |
| `src/subagents/route.ts` (`registerSubagentRouting`) | `[local]` | Subagent router | Normalize agent aliases & explicit `input.model` prefixes |
| `src/todo/state.ts` & `src/todo/tool.ts` | `[local]` | Todo tracker | 1-based numeric fallback (`slugAt`) & idempotent `completeItem` |
| `src/core/tools.ts` (`baselineToolDefinitions`) | `[shared]` | Tool definitions | Add `SEARCH_PREFERENCE` & `READ_PREFERENCE` guidelines |
| `src/cli/background.ts` (`backgroundTasksAdapter`, `:135`) | `[shared]` | Background bash wrapper | Add `read`/`search` steering guideline to wrapped `bash` |
| `docs/PRDs/v1/ROADMAP.md` | `[owner]` | PRD tracking | Register FR for subagent/todo ergonomics & tool guidelines |

## Non-Goals

- Removing `contact_supervisor` from top-level sessions (`pi-subagents` `native-supervisor-channel.js:195-216` keeps it registered intentionally for fork prompt-cache parity; `6 / 7` top-level error calls stem from that parity tradeoff and stay out of scope).
- Changing `pi-subagents` upstream async/external-cli lifecycle (already upgraded to `0.88.1`; remaining external-cli routing belongs to `PRD-062`).

## Verification

Opus 5.5 high identified that async children use a separate registry and that shell guidance named unavailable tools on no-builtin-tools launches. Both regressions failed before the review fix. The focused run passed 22 cases across five files, including repeated todo_update calls and preserving existing agent selectors. The installed upstream agent resolver returns an empty result for missing names and reports ambiguity separately.

The integrated implementation at `a32add1` passed `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The full suite passed 1,298 tests with 12 skipped. [GitHub Actions run 47019924518](https://github.com/jonit-dev/lean-pi/actions/runs/47019924518)
