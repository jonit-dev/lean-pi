# PRD-068: Transient Rate-Limit Recovery and Quota Classification

**Status:** DONE — 2026-12-02. All acceptance criteria and phases verified.
**Priority:** P0 — 104 transient 429 rate-limit errors killed 4 sessions on the spot, burned 14s retry budgets in 3 tries, and pushed burst retries into 60m external CLI fallbacks.
**Complexity:** 2 (MEDIUM); risk override: none.
**Owner:** Joao
**Depends on:** None

## Problem

Mined sessions (`2026-11-14` through `2026-12-02`, 257 non-tmp sessions) show transient provider throttling killing active runs unnecessarily and exhausting retry budgets prematurely:

- `104` `429: rate_limit_error` events occurred across `40` sessions (`28` consecutive streaks of `>= 2`, max streak `4`), alongside `12` `GoUsageLimitError` events, `1` `FreeUsageLimitError`, `10` `402 Insufficient balance`, `17` `403 Model access is disabled`, and `1` `claude: claude exceeded 3600000ms` timeout.
- `43 / 257` sessions ended with `stopReason: "error"`, including `12` terminated directly on `429` (`GoUsageLimitError: 7`, `rate_limit_error: 4`, `other_429: 1`). Example simultaneous multi-session drops at `2026-11-29T18:40:57-59Z`: `2026-11-29T18-27-03-276Z_01a2288f-81eb-765f-ba36-1f210355c1fa.jsonl`, `2026-11-29T18-39-52-328Z_01a2289b-...jsonl`, and `2026-11-29T18-40-22-608Z_01a2289b-...jsonl`.
- Currently Pi's built-in `SETTINGS_DEFAULTS.retry` gives only `3` retries at `baseDelayMs: 2000` (`2s + 4s + 8s = 14s` total backoff). When a `20–45s` burst window outlasts `14s` (observed in `2026-11-22T02-20-26-701Z_01a2010e-08cd-70fa-bced-cffff9eb84c0.jsonl` L379–389, which exhausted retries at `02:41:40 -> +2s -> +4s -> +8s` and then fell back to `claude`, hanging `3600000ms` until `03:41:56`), `src/backends/session-limits.ts:25` matches `\b429\b|rate[ -]?limit` under the same `limit` bucket as `402` quota exhaustion.
- Because `src/index.ts:1161-1182` treats every `kind === "limit"` equally in `agent_before_settle`, a brief per-minute `429` cools down the fast native backend (`opencode-go`, `$0.15/M` input, `$0.003/M` cached) for `5 minutes` (`DEFAULT_LIMIT_COOLDOWN_MS`) and forces fallback onto `claude`/`codex` external CLI backends (`60m` turn timeout).
- Waiting inside `agent_before_settle` is unsafe: in Pi `agent-session.js`, `agent.finishRun()` clears `activeRun` before `_runBeforeSettleBoundary()`, so `ctx.signal` is `undefined` there and any async timer inside `agent_before_settle` would block `session.abort()`.

## Solution

Separate transient concurrency throttling from hard quota exhaustion, use Pi's native `_prepareRetry` (`_retryAbortController`, Esc-abortable) with an extended default retry budget, and keep transient rate-limit retries off slow external CLI harnesses unless quota is genuinely depleted.

```mermaid
flowchart TD
  Err["Assistant Failure"] --> Cls{"classifyAssistantFailure()"}
  Cls -->|"transient_rate_limit (HTTP 429 rate_limit)"| Retry["Pi _prepareRetry (5 retries, 2s base = 62s Esc-safe)"]
  Retry -->|"Recovers"| Resume["Continue on opencode-go ($0.003/M cached)"]
  Retry -->|"Exhausted after 62s"| NativeFB{"resolveRoleAvoiding(..., nativeOnly: true)"}
  NativeFB -->|"Alt native model exists"| SwitchN["Switch native model + retry"]
  NativeFB -->|"None available"| Surface["Stop cleanly & explain throttling (no 60m CLI hang)"]
  Cls -->|"quota (GoUsageLimitError / 402)"| Cool["Mark 5m cooldown & allow CLI fallback"]
  Cls -->|"auth (401 / 403)"| StopA["Surface auth/model access error"]
```

1. **Extend Pi's Esc-safe retry defaults (`ensureRetryDefaults`):** Configure Pi's `settings.json` inside `resolveAgentDir()` (`src/cli/launch.ts:412-418`) and session startup (`src/index.ts`) so unset `retry` settings default to `{ enabled: true, maxRetries: 5, baseDelayMs: 2000 }` (`2s + 4s + 8s + 16s + 32s = 62s` total Esc-abortable backoff via Pi's `_retryAbortController`), without overwriting explicit user `retry` settings. Pi's `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` already skips `GoUsageLimitError`.
2. **Split `transient_rate_limit` from `quota` and `auth`:** Update `src/backends/session-limits.ts` (`AssistantFailureKind = "transient_rate_limit" | "quota" | "auth"`). Classify `GoUsageLimitError`, `FreeUsageLimitError`, `402`, and `insufficient (account) funds` as `"quota"`; classify generic `429` / `rate_limit` as `"transient_rate_limit"`.
3. **Constrain fallback in `agent_before_settle`:** Update `resolveRoleAvoiding` (`src/core/roles.ts:69-84`) to accept `{ nativeOnly?: boolean }` and update `src/index.ts:1161-1182` so `"transient_rate_limit"` retries only across native backends (or yields cleanly without blocking `session.abort()` or invoking `claude`/`codex` CLI), reserving external CLI fallback for `"quota"` failures. Register behavioral config notes in `docs/PRDs/v1/ROADMAP.md`.

## Acceptance Criteria

- [x] AC-1: `ensureRetryDefaults` writes `{ enabled: true, maxRetries: 5, baseDelayMs: 2000 }` into Pi `settings.json` only when unset, preserving explicit user overrides. proof: `pnpm vitest run tests/cli/launch.spec.ts`
- [x] AC-2: `classifyAssistantFailure` returns `"transient_rate_limit"` for HTTP `429` / `rate_limit_error`, `"quota"` for `GoUsageLimitError`, `FreeUsageLimitError`, `402`, and `"auth"` for `401`/`403`. proof: `pnpm vitest run tests/backends/session-limits.spec.ts`
- [x] AC-3: `resolveRoleAvoiding` with `nativeOnly: true` never returns an `external_harness` backend from `ROLE_FALLBACK_CHAINS`. proof: `pnpm vitest run tests/backends/session-limits.spec.ts`
- [x] AC-4: `agent_before_settle` on exhausted `"transient_rate_limit"` attempts neither triggers `claude`/`codex` fallback nor awaits an unabortable timer. proof: `pnpm vitest run tests/cli/session-fallback.spec.ts`
- [x] AC-5: Existing `quota` (`GoUsageLimitError` / `402`) handling still triggers `SessionLimits` cooldown plus fallback cleanly with green full suite checks. proof: `pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Execution Phases

#### Phase 1: Esc-Safe Pi Retry Defaults (`[shared]`)
- Add `ensureRetryDefaults(agentDir, settingsOverride?)` using atomic temp+rename (`src/subagents/index.ts:118-141` pattern) inside `src/cli/launch.ts` around `resolveAgentDir` (`:412-418`), invoking it on launch and in `src/index.ts` session init so nested sessions get the `5`-retry / `2000ms` base window without mutating user-configured `retry` keys.
- [x] Phase 1 complete: unset Pi `retry` settings initialize to 5 retries at 2000ms base delay while user overrides stay untouched. proof: `pnpm vitest run tests/cli/launch.spec.ts`

#### Phase 2: Three-Way Failure Classification (`[local]`)
- Refactor `src/backends/session-limits.ts:16-60` (`AssistantFailureKind = "transient_rate_limit" | "quota" | "auth"`), separating `QUOTA` (`GoUsageLimitError`, `FreeUsageLimitError`, `\b402\b`, `insufficient (account) funds`, explicit quota exhaustion) from `TRANSIENT_RATE_LIMIT` (`\b429\b`, `rate[ -]?limit`) before regex fallback, and update existing `tests/backends/session-limits.spec.ts` expectations (`"limit"` -> `"quota"` / `"transient_rate_limit"`).
- [x] Phase 2 complete: unit suite verifies red-to-green classification for 429 rate limits, GoUsageLimitError, FreeUsageLimitError, 402, and 403 messages. proof: `pnpm vitest run tests/backends/session-limits.spec.ts`

#### Phase 3: Native-Only Transient Fallback and Verification (`[owner]`)
- Extend `resolveRoleAvoiding` in `src/core/roles.ts:69-84` with `options?: { nativeOnly?: boolean }`, update `agent_before_settle` in `src/index.ts:1161-1182` to pass `nativeOnly: true` on `"transient_rate_limit"`, update `docs/PRDs/v1/ROADMAP.md` with the FR entry, and move this PRD to `docs/PRDs/v1/done/` once verified.
- [x] Phase 3 complete: integration test proves 429 streaks avoid external CLI fallback while full checks pass. proof: `pnpm vitest run tests/cli/session-fallback.spec.ts && pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Integration Ledger

| Component / File | Lane | Owner | Notes |
| --- | --- | --- | --- |
| `src/cli/launch.ts` (`resolveAgentDir`) | `[shared]` | Launch adapter | Seed `retry: { enabled: true, maxRetries: 5, baseDelayMs: 2000 }` when missing |
| `src/backends/session-limits.ts` (`classifyAssistantFailure`) | `[local]` | Backends module | Split `transient_rate_limit` vs `quota` vs `auth` |
| `src/core/roles.ts` (`resolveRoleAvoiding`) | `[local]` | Role resolver | Add `nativeOnly` option filtering out `external_harness` |
| `src/index.ts` (`agent_before_settle`) | `[owner]` | Session hook orchestrator | Route `"transient_rate_limit"` away from `claude`/`codex` fallback |
| `docs/PRDs/v1/ROADMAP.md` | `[owner]` | PRD tracking | Register FR for transient throttling vs quota split |

## Non-Goals

- Sleeping or polling inside `agent_before_settle` (`ctx.signal` is `undefined` there after `finishRun()`).
- Cross-process global token-bucket coordination across separate OS terminals (deferred unless `62s` Esc-abortable retry + native fallback proves insufficient in next session mine).

## Verification

Opus 5.5 high identified classification precedence, disk writes from injected SDK settings, and missing terminal warnings. Review regressions failed before the fixes. All 69 focused tests then passed using an isolated home. The built CLI smoke confirmed the exact retry settings existed before the first provider request. The session tests cover real Pi Escape cancellation and quota fallback to a stub CLI.

The integrated implementation at `a32add1` passed `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The full suite passed 1,298 tests with 12 skipped. [GitHub Actions run 47019924518](https://github.com/jonit-dev/lean-pi/actions/runs/47019924518)
