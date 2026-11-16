# PRD-066 — LeanPi runs on pi-subagents 0.88, and Studio's worker fan-out runs on it

**Status:** IN PROGRESS — phases 1–2 implemented and verified locally; publish (AC-5) and the live proofs (AC-7, AC-8) wait on the Opus 5.5 review gate.
**Priority:** P1 — LeanPi's pinned pi-subagents 0.70.1 refuses every background child on Pi 1.5, and only a text patch in Studio's image hides it (AC-7). Each upstream fix since 0.70 stays out of reach until AC-1 to AC-5 land.
**Complexity:** 5 (MEDIUM); risk override: none.
**Owner:** Joao
**Depends on:** None

## Context

- LeanPi 0.1.28 pins `pi-subagents` 0.70.1. On Pi 1.5.2, its background runner requires
  `@earendil-works/chord` and `@earendil-works/pi-agent-core/node`. Pi 1.5 ships neither, so every
  background child fails with "Background children require the host npm package…". Upstream fixed
  this in 0.75 and 0.78.
- Studio's image (`threenative-live-studio/hosting/cloudflare/sandbox/patch-pi-subagents.mjs`)
  backports those two upstream rules into the installed file. It is verified in production image
  4ea6f1f8 (background worker exit 0, run complete). This PRD replaces that patch.
- Bump to 0.88.1, measured on 2026-11-15 (baseline `main` 0552330: 1 failing file,
  `tests/runtime/verifiers.test.ts`, which is out of scope):
  - Without a fix: 37 failing files. `bundledEntry` reads `package.json` next to the entry file, and
    0.88 moved the entry to `bundle/index.js`.
  - With the lookup fix on branch `fix/pi-subagents-088`: 8 failing files. Their causes are in the
    acceptance criteria below.
- **Breaking change in 0.74.0:** the `subagent` tool no longer takes `workflowScript` or
  `workflowScriptPath`. A workflow is now a ```` ```js workflow ```` block in the same reply plus
  `subagent({ workflow: true })`, or `workflow: "./path.js"`. An old call answers "workflowScript was
  removed; …".
- Studio sends only `workflowScript`:
  - The turn rule teaches it: `src/goalLoop.ts:264`.
  - The worker rows read the script's `label`s from the tool arguments:
    `src/server/agents/protocol/leanpi.ts:251`.
  - Background workers are read from the run folder: `src/server/turns.ts:171`, `:254`.

## Solution

1. LeanPi moves to 0.88.1. Every place that reads the package root walks up to the nearest
   `package.json`. Each 0.88 behavior change that a test catches is fixed at its cause:
   selection, routing, the concurrency clamp and the sub-agent row.
2. The concurrency clamp (`clampSubagentOverride`, `src/subagents/index.ts:207`) applies to a call
   with a `workflow` field, not `workflowScript`.
3. Studio teaches `workflow: true` with the script in a ```` ```js workflow ```` block. Its parser
   reads the worker labels from that block in the same assistant message.
4. Studio installs LeanPi 0.1.29 and deletes its image patch.

Risk: the gateway model (`deepseek-v4.1-flash`) must write the block and the call in one reply. AC-8
proves this on a live turn.

## Acceptance Criteria

- [x] AC-1 [local]: LeanPi finds its bundled 0.88.1 copy, and selects or refuses a user-installed copy as it did on 0.70.1. proof: `pnpm vitest run tests/subagents/native-selection.spec.ts tests/subagents/cli-entry.spec.ts tests/subagents/duplicate.spec.ts` — Evidence: 2026-11-15: 3 files / 23 tests pass on 0.88.1. 0.88 resolves the entry to `bundle/index.js`; the bundled lookup walks to the nearest manifest, a configured copy resolves to that same entry, and Pi loads one copy (`test_files 3 passed`).
- [x] AC-2 [local]: A `workflow: true` fan-out of 5 children runs all 5, at most 3 at once, and the clamp lowers a too-high `globalConcurrencyLimit` on a `workflow` call. proof: `pnpm vitest run tests/subagents/concurrency.spec.ts tests/subagents/run.spec.ts tests/subagents/limit.spec.ts` (migrated from `workflowScript`) — Evidence: 2026-11-15: 3 files / 20 tests pass (concurrency 6, run 2, limit 12). The stub carries the script as a ```js workflow block plus the call in one assistant message; observed peak overlap is 3, 2 and 5 at the provider boundary, and the clamp acts on a `workflow`/script-path call, never a plain child.
- [x] AC-3 [local]: A plain `{agent, task}` child is routed to its role's model (`local/m-quick:low`), and the notice names it. proof: `pnpm vitest run tests/subagents/route.spec.ts` — Evidence: 2026-11-15: 7 tests pass. Discovery is imported from the package root above 0.88's `bundle/` entry, so `worker` routes to `local/m-quick:low` with the notice `subagent worker → m-quick · low (LOW)`; `claude-code` (external-cli) is declined.
- [x] AC-4 [local]: The compact UI sub-agent row reads "name: model (Effort)" and keeps the status dot. proof: `pnpm vitest run tests/cli/compact-ui.spec.ts` — Evidence: 2026-11-15: 5 tests pass. The row reads `Subagent Alpha: m-quick (Low)` and `reviewer: Opus 5.5 (High)`, an external runner reads `Claude Code`, and the package's success/error dot is kept.
- [ ] AC-5 [local]: The full suite fails only the baseline file, and the published-package test pins 0.88.1. proof: `npm run prepublishOnly`, then `npm publish` of 0.1.29 — Evidence: local half green 2026-11-15: `npm run prepublishOnly` exit 0 (build, typecheck, oxlint, 179 files / 1221 tests; the cost gate reports `skipped` unless `LEANPI_COST_GATE=1`, its shipped default). `tests/runtime/verifiers.test.ts` passed in this run. `npm publish` of 0.1.29 is deliberately held until the Opus 5.5 review approves.
- [x] AC-6 [local]: Studio's turn rule teaches `workflow: true`, and its parser gives every worker a row named by its `label` from the ```` ```js workflow ```` block (read from the workflow trace, or from the background run's status), never showing the script as chat text. proof: Studio `pnpm vitest run src/server/agents/protocol` (one new case on a recorded 0.88 reply) — Evidence: 2026-11-15: 1 file / 1 test on the reply recorded from a real 0.88 turn (`__fixtures__/leanpi-0.88-fanout.jsonl`): one row keyed by the call names `Greet A, Greet B`, and the script is not shown as chat text. The turn rule and round prompt teach the block plus `subagent({workflow: true})`. Studio gate green: typecheck, lint, 22 files / 363 tests, build.
- [ ] AC-7 [local]: The Studio image with LeanPi 0.1.29 and no `patch-pi-subagents.mjs` runs a background worker to exit 0, with no "Background children require" error. proof: `pnpm cf:image`, then in the image `leanpi --print --mode json` with a `subagent` call that has `async: true`, and read that run's `status.json` — Evidence: pending.
- [ ] AC-8 [shared]: On production, a build turn starts a fan-out, and every worker row runs and finishes. proof: `pnpm ship`, then one live turn in a new session — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Bundled pi-subagents load | `prepareSubagents` → `bundledEntry`, `src/subagents/index.ts` | Lookup next to the entry → walk up to the nearest manifest | AC-1 |
| Workflow fan-out | Model's `subagent({workflow: true})` → pi-subagents 0.88 | `workflowScript` (removed upstream) | AC-2, AC-8 |
| Studio worker rows | `src/server/agents/protocol/leanpi.ts:251` | Labels from tool arguments → labels from the reply block | AC-6, AC-8 |
| Background children in the image | `hosting/cloudflare/Dockerfile` leanpi install | `patch-pi-subagents.mjs` deleted | AC-7 |

## Execution Phases

#### Phase 1: LeanPi passes its suite on 0.88.1
**Status:** DONE
**Files:**
- `package.json` and `pnpm-lock.yaml`: pin 0.88.1.
- `src/subagents/index.ts`: manifest walk (already on branch `fix/pi-subagents-088`), the second
  lookup for a configured copy, and the clamp on `workflow`.
- `src/subagents/route.ts`: routing.
- `src/subagents/card.ts`: the sub-agent row.
- The five specs named in AC-1 to AC-4.
**Implementation:** Fix one failing spec at a time, at its cause. Upstream's CHANGELOG
(0.71 to 0.88) names each behavior change. Migrate test fixtures from `workflowScript` to
`workflow: true` plus the reply block. Do not loosen an assertion to make it pass.
**Verification:** AC-1 to AC-5.

#### Phase 2: Studio uses `workflow: true` on LeanPi 0.1.29
**Status:** IN PROGRESS — code and AC-6 done; AC-7 waits on the publish
**Files:**
- `src/goalLoop.ts`: the turn rule.
- `src/server/agents/protocol/leanpi.ts`: the parser.
- `src/server/turns.ts`: only if the run-folder shape changed.
- `hosting/cloudflare/Dockerfile`: `leanpi@0.1.29`, patch step removed.
- Delete `hosting/cloudflare/sandbox/patch-pi-subagents.mjs`.
**Implementation:** Record one real 0.88 `--mode json` reply with a fan-out and use it as the parser
fixture. Studio's other agent lane owns `src/server/agents/roles.ts` (commit `7acee22`). Change the
rule text only where it names `workflowScript`.
**Verification:** AC-6, AC-7. Then run Studio's gate: `pnpm typecheck && pnpm lint && pnpm test && pnpm build`.

#### Phase 3: Ship and prove it live
**Status:** NOT STARTED
**Files:** none.
**Implementation:** `pnpm ship` from Studio `main`. Open a new session, start one build turn, and
watch the worker rows.
**Verification:** AC-8.
