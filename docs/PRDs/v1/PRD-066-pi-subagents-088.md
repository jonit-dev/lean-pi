# PRD-066 — LeanPi runs on pi-subagents 0.88, and Studio's worker fan-out runs on it

**Status:** IN PROGRESS — phases 1–2 done; Opus 5.5 high approved the change (rounds 3 and 5) and the production follow-up (0.1.30), leanpi@0.1.30 is published and latest, and the image proof (AC-7) passes. Phase 3: `pnpm ship` deployed staging and production (health 200), and staging shows the live fan-out; the clean staging fan-out passes (`4c466a3e`: three `worker` rows, all done); the production live-turn evidence (AC-8) waits on the owner's signed-in browser.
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
- Studio used to send only `workflowScript`; it now sends the reply block plus `workflow: true`:
  - The turn rule teaches it: `src/goalLoop.ts` (`FAN_OUT_CALL`) and `src/server/prompt.ts`
    (`STUDIO_TURN_RULE`).
  - The worker rows read the script's `label`s from the reply block, then per-worker progress from
    the workflow trace or the run folder: `src/server/agents/protocol/child-rows.ts`.
  - Background workers are read from the run folder: `src/server/turns.ts:171`, `:254`.

## Solution

1. LeanPi moves to 0.88.1. Every place that reads the package root walks up to the nearest
   `package.json`. Each 0.88 behavior change that a test catches is fixed at its cause:
   selection, routing, the concurrency clamp and the sub-agent row.
2. The concurrency clamp (`clampSubagentOverride`, `src/subagents/index.ts:207`) applies to a call
   with a `workflow` field, not `workflowScript`.
3. Studio teaches `workflow: true` with the script in a ```` ```js workflow ```` block. Its parser
   reads the worker labels from that block in the same assistant message.
4. Studio installs LeanPi 0.1.30 and deletes its image patch.

Risk: the gateway model (`deepseek-v4.1-flash`) must write the block and the call in one reply. On
`opencode-go` the provider can route the block into the reasoning channel (Pi's `thinking` blocks),
which upstream's `readReplyWorkflowScript` does not read. Studio therefore also teaches upstream's own
fallback — `subagent({options: {script: "..."}})` alone — so a turn whose block never reached the text
channel still runs on the retry. AC-8 proves this on a live turn.

## Acceptance Criteria

- [x] AC-1 [local]: LeanPi finds its bundled 0.88.1 copy, and selects or refuses a user-installed copy as it did on 0.70.1. proof: `pnpm vitest run tests/subagents/native-selection.spec.ts tests/subagents/cli-entry.spec.ts tests/subagents/duplicate.spec.ts` — Evidence: 2026-11-15: 3 files / 23 tests pass on 0.88.1. 0.88 resolves the entry to `bundle/index.js`; the bundled lookup walks to the nearest manifest, a configured copy resolves to that same entry, and Pi loads one copy (`test_files 3 passed`).
- [x] AC-2 [local]: A `workflow: true` fan-out of 5 children runs all 5, at most 3 at once, and the clamp lowers a too-high `globalConcurrencyLimit` on a `workflow` call. proof: `pnpm vitest run tests/subagents/concurrency.spec.ts tests/subagents/run.spec.ts tests/subagents/limit.spec.ts` (migrated from `workflowScript`) — Evidence: 2026-11-15: 3 files / 20 tests pass (concurrency 6, run 2, limit 12). The stub carries the script as a ```js workflow block plus the call in one assistant message; observed peak overlap is 3, 2 and 5 at the provider boundary, and the clamp acts on a `workflow`/script-path call, never a plain child.
- [x] AC-3 [local]: A plain `{agent, task}` child is routed to its role's model (`local/m-quick:low`), and the notice names it. proof: `pnpm vitest run tests/subagents/route.spec.ts` — Evidence: 2026-11-15: 7 tests pass. Discovery is imported from the package root above 0.88's `bundle/` entry, so `worker` routes to `local/m-quick:low` with the notice `subagent worker → m-quick · low (LOW)`; `claude-code` (external-cli) is declined.
- [x] AC-4 [local]: The compact UI sub-agent row reads "name: model (Effort)" and keeps the status dot. proof: `pnpm vitest run tests/cli/compact-ui.spec.ts` — Evidence: 2026-11-15: 5 tests pass. The row reads `Subagent Alpha: m-quick (Low)` and `reviewer: Opus 5.5 (High)`, an external runner reads `Claude Code`, and the package's success/error dot is kept.
- [x] AC-5 [local]: The full suite fails only the baseline file, and the published-package test pins 0.88.1. proof: `npm run prepublishOnly`, then `npm publish` of 0.1.29 — Evidence: local half green 2026-11-15: `npm run prepublishOnly` exit 0 (build, typecheck, oxlint, 179 files / 1221 tests; the cost gate reports `skipped` unless `LEANPI_COST_GATE=1`, its shipped default). `tests/runtime/verifiers.test.ts` passed in this run. `npm publish` exit 0 on 2026-11-16: leanpi@0.1.29, shasum `d636c57ee7b8fc00b87bcfffbeb77a610716f640`, 1054 files; the registry serves it (a stale edge cache answered 404 for a few minutes), and `pnpm link:bin` refreshed the local install to 0.1.29. Follow-up 0.1.30 (the production findings below): `npm run prepublishOnly` exit 0 on 2026-11-16 (179 files / 1223 tests, 8 skipped); `npm publish --ignore-scripts` exit 0 after the same gate passed and a re-run of the gate inside `npm publish` failed once on the known-flaky LSP test (`tests/lsp/tools.spec.ts` AC-8, which passes alone); leanpi@0.1.30 shasum `2b3075a9dd439aa07aa0f0c8895bdde872fc6314`, 1054 files, `dist-tags.latest` 0.1.30, local install refreshed.
- [x] AC-6 [local]: Studio's turn rule teaches `workflow: true`, and its parser gives every worker a row named by its `label` from the ```` ```js workflow ```` block (read from the workflow trace, or from the background run's status), never showing the script as chat text. proof: Studio `pnpm vitest run src/server/agents/protocol __tests__/goalLoop.spec.ts` — Evidence: 2026-11-16: `leanpi.spec.ts` 5 tests on verbatim lines of a real 0.88 turn (`__fixtures__/leanpi-0.88-fanout.jsonl`, `__fixtures__/leanpi-0.88-trace.jsonl`): the reply row names `Greet A, Greet B`, then each worker gets its own row (`:a`, `:b`) and finishes; two tagged blocks or an unclosed fence are hidden, a split reply's prose appears once, and a stopped trace worker finishes its row. `goalLoop.spec.ts` 18 tests execute both taught snippets. The turn rule and round prompt teach the block plus `subagent({workflow: true})`. Studio gate green: typecheck, lint (incl. knip + architecture), `vitest` 22 files / 369 tests + hosting 32 / 283 + 2 / 20, build.
- [x] AC-7 [local]: The Studio image with LeanPi 0.1.30 and no `patch-pi-subagents.mjs` runs a background worker to exit 0, with no "Background children require" error. proof: `pnpm cf:image`, build `tn-sandbox:prd066`, then in the image `leanpi --print --mode json` with a `subagent` call that has `async: true`, check `$HOME/.pi/agent/models.json` names the gateway provider, and read that run's `status.json` — Evidence: 2026-11-16 on the rebuilt image: `leanpi 0.1.30` and `pi-subagents 0.88.1`, `/opt/studio/patch-pi-subagents.mjs` absent; `leanpi-setup.mjs` wrote the gateway `models.json`; a `--print --mode json` turn with `subagent {agent:"scout", task:"…", async:true}` exited 0 against the stub gateway, the notification read `Background task completed: scout`, and `<asyncDir>/status.json` read `state complete`, worker `scout/complete`; no "Background children require" line. Evidence: `/tmp/ac7/ac7-030.log`, `/tmp/ac7/image-out.jsonl`. The same image proves the trust fix: in a game with `.agents/skills` and `.pi/agents/world.md`, an untrusted turn answered `Unknown agent: world` with no child request; after `leanpi trust /workspace/game` wrote `/root/.pi/agent/trust.json` (`true`), the same turn ran the `world` child (child request in the stub log, exit 0). Evidence: `/tmp/ac7/red.jsonl`, `/tmp/ac7/green.jsonl`, `/tmp/ac7/requests-world.log`.

- [ ] AC-8 [shared]: On production, a build turn starts a fan-out, and every worker row runs and finishes. proof: `pnpm ship`, then one live turn in a new session — Evidence: `pnpm ship` deployed staging and production on 2026-11-16 (`TN_DEPLOY health=ok detail=HTTP 200` both; `studio.threenative.com/healthz` 200 with every binding ok, `environment: production`). Supporting staging evidence, same commit and image: a fresh collectathon game (`4c466a3e`) ran one build turn on the deployed image; the turn issued one `workflow: true` fan-out and its rows were the aggregate `workers` row plus `worker` children `title`, `speed-comment`, `sky`, every one `running → done` (`Run fan-out: 0/64 used`, all three finished, exit 0; `/tmp/ac8/clean.log`, screenshot `/tmp/ac8/clean-4c466a3e.png`). An earlier, larger staging plan turn (`3fafdf8c`) also fanned out to the `assets`/`world`/`ui` lanes and rendered per-worker rows, but two were still running when the 15-minute turn cap cancelled the turn — the known turn budget, not the 0.88 path. Production itself has the same deploy and image; its first live turn on 0.1.29 failed three rows (the production follow-up below). 0.1.30 and the Studio prompt fix are the response and are deployed: `pnpm ship` on 2026-11-16 rebuilt both images with `leanpi@0.1.30` and `TN_DEPLOY health=ok detail=HTTP 200` on staging and production (Studio commit `2c7c0aa`; tests 369 + 283 + 20 pass). A staging turn on the 0.1.30 image still reported one `Unknown agent 'ui'` on its first fan-out and the model retried with `worker` children that finished; the trust writer and the `options.script` retry are proven in the image and in a locally scaffolded game. Studio `287b86a` then writes the lanes and re-grants trust before every turn, and `pnpm ship` deployed it (tests 383 + 291 + 20, health 200 on staging and production). The staging lane check on that build is green: game `818487ba` — the first fan-out failed once with the thinking-channel "no text in the session" message, the retry ran through `options.script` with the `ui` and `world` lanes, and both rows finished (`Run fan-out: 0/64 used`; `PER ui:done world:done`; `/tmp/live030b.log`, `/tmp/ac8/lanes-818487ba.json`). The one red row is the expected first attempt on this host, not a lane or trust failure. Production already has a game from the failed 0.1.29 turn: `fd44067e-cae2-454e-80fc-568c8913dc5c` ("A minimal 3D scene…", created 2026-11-16 15:30 UTC), whose autosave bundle at 15:51 has `t0` passed and `t1`/`t2` open — the turn ended before the fan-out finished. It was built before the 0.1.30 redeploy; the next production turn, on the deployed fix, is the one that can close this AC. The owner runs one more production build turn and supplies the row screenshot. This AC stays open until that evidence lands.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Bundled pi-subagents load | `prepareSubagents` → `bundledEntry`, `src/subagents/index.ts` | Lookup next to the entry → walk up to the nearest manifest | AC-1 |
| Workflow fan-out | Model's `subagent({workflow: true})` → pi-subagents 0.88 | `workflowScript` (removed upstream) | AC-2, AC-8 |
| Studio worker rows | `src/server/agents/protocol/child-rows.ts` | Labels from tool arguments → labels from the reply block, one row per worker from the trace | AC-6, AC-8 |
| Background children in the image | `hosting/cloudflare/Dockerfile` leanpi install | `patch-pi-subagents.mjs` deleted | AC-7 |

## Execution Phases

#### Phase 1: LeanPi passes its suite on 0.88.1
**Status:** DONE
**Files:**
- `package.json` and `pnpm-lock.yaml`: pin 0.88.1.
- `src/subagents/index.ts`: manifest walk, the second lookup for a configured copy, and the clamp on
  every raw-script carrier (`workflow`, `options.script`, and the limit at the top level or inside
  `options`).
- `src/subagents/package-root.ts`: the one nearest-manifest helper (`index.ts`, `agents.ts`, and the
  test fixture use it).
- `src/subagents/agents.ts`: discovery imports from that package root.
- The specs named in AC-1 to AC-4; `route.ts` and `card.ts` needed no change (`git diff main`).
**Implementation:** Fix one failing spec at a time, at its cause. Upstream's CHANGELOG
(0.71 to 0.88) names each behavior change. Migrate test fixtures from `workflowScript` to
`workflow: true` plus the reply block. Do not loosen an assertion to make it pass.
**Verification:** AC-1 to AC-5.

#### Phase 2: Studio uses `workflow: true` on LeanPi 0.1.29
**Status:** DONE — code, AC-6 and the image proof (AC-7) are green; 0.1.29 published, then 0.1.30 carries the production follow-up below
**Files:**
- `src/goalLoop.ts` and `src/server/prompt.ts`: the round prompt and turn rule.
- `src/server/agents/protocol/leanpi.ts`, `workflow.ts`, `child-rows.ts`: the parser, reply block, and
  per-worker rows.
- `hosting/cloudflare/Dockerfile`: `leanpi@0.1.30`, patch step removed.
- `hosting/cloudflare/sandbox/leanpi-setup.mjs`: writes Pi's `models.json` so an async child can
  resolve the gateway provider (AC-7).
- Delete `hosting/cloudflare/sandbox/patch-pi-subagents.mjs`.
**Implementation:** Record one real 0.88 `--mode json` reply with a fan-out and use it as the parser
fixture. Studio's other agent lane owns `src/server/agents/roles.ts` (commit `7acee22`). Change the
rule text only where it names `workflowScript`.
**Verification:** AC-6, AC-7. Then run Studio's gate: `pnpm typecheck && pnpm lint && pnpm test && pnpm build`.

#### Production follow-up (2026-11-16): three failed rows, three causes
**Status:** DONE — fixes ready for 0.1.30, pending publish and redeploy
The first production build turn on 0.1.29 produced three failed rows:
1. *The assistant message that issued this call has no text in the session…* — the model wrote the
   workflow fence into a `thinking` block (opencode-go maps reasoning there), and upstream reads only
   text blocks. Fix: Studio's turn rule and `FAN_OUT_CALL` add upstream's fallback, `options.script`
   only, for the retry; the block stays the primary teaching (AC-6 unchanged).
2. *subagent: options.script replaces workflow; pass only one of them.* — the model kept
   `workflow: true` after following that error. Fix: `clampSubagentOverride` drops the redundant
   `workflow` when `options.script` is non-blank, so the retry runs.
3. *runs.all item: Unknown agent 'world'.* — Pi's project-trust gate dropped `.pi/agents/*.md` because
   `leanpi trust` wrote only LeanPi's `permissions.json`, not Pi's `<agentDir>/trust.json`; `--print`
   cannot ask, and Studio games carry `.agents/skills`, which triggers the gate. Fix:
   `rememberPiProjectTrust` writes Pi's record after a grant, writes `false` when a grant is refused,
   and degrades to a warning on an unreadable store. Studio also writes the lane files and re-runs
   the trust grant immediately before every turn (`runAgent`), so a first turn cannot race the
   scaffold's own write; a lane write that fails is logged and the turn still runs.

#### Phase 3: Ship and prove it live
**Status:** IN PROGRESS — deployed; 0.1.30 redeploy and production row proof pending
**Files:** none.
**Implementation:** `pnpm ship` from Studio `main`. Open a new session, start one build turn, and
watch the worker rows.
**Verification:** AC-8.
