# PRD-070: Bounded Image Compression and High-Water Context Pruning

**Status:** DONE — 2026-12-02. All acceptance criteria and phases verified.
**Priority:** P1 — 549 uncompressed image blocks bloated 63 sessions by 474.5 MB (up to 52.06 MB / 49 images in one session).
**Complexity:** 2 (MEDIUM); risk override: none.
**Owner:** Joao
**Depends on:** None

## Problem

Multimodal sessions retain uncompressed PNG screenshots and read images indefinitely in live history, causing multi-megabyte JSONL bloat and unnecessary token/compaction pressure:

- Mined sessions (`2026-11-14` through `2026-12-02`, 257 non-tmp sessions) contain `549` image blocks totaling `474.5 MB` across `63` sessions.
- Heavy offenders include `2026-11-15T04-12-49-321Z_01a1dd68-6728-713d-9929-b36de1f234c1.jsonl` (`52.06 MB` across `29` images; L228: `2902KB`, L322: `3144KB`, L334: `3213KB` 1280x720 lossless PNGs), `2026-11-17T06-27-36-206Z_01a1e830-848e-7560-be33-9149b8c3db43.jsonl` (`31.28 MB`, `49` imgs), `2026-11-27T23-18-38-562Z_01a21f4d-bee1-73c4-979f-969e3bc29b3c.jsonl` (`22.52 MB`, `22` imgs), and `2026-11-27T18-08-55-979Z_01a21e32-32aa-74c3-be85-b93f81b77ea2.jsonl` (`19.99 MB`, `22` imgs). Across the top `15` image sessions, `read` emitted `257` images (`323.82 MB`) and `take_screenshot` emitted `6` images (`5.81 MB`).
- Two code gaps let raw images bypass LeanPi's artifact pipeline:
  1. `installToolOutputPipeline` (`src/index.ts:357-371`) returns early at `:362` (`if (text.length === 0) return undefined;`), so image-only or short-text `tool_result` blocks from `read` and MCP screenshot tools are never archived or downsized on admission.
  2. There is no live image count or byte cap; only provider refusal triggers `dropRefusedImages` (`src/context/image-refusal.ts:18-31`) inside `agent_before_settle` (`src/index.ts:1161-1163`).
- Naive per-turn eviction must be avoided: evicting an earlier turn's image on every turn mutates the prompt prefix and busts the entire KV cache on every step.

## Solution

Compress oversized images once at tool-result admission using Pi's public `resizeImage` helper while preserving originals in `ArtifactStore`, and evict older live images only in batches when high-water caps trip.

```mermaid
flowchart TD
  TR["tool_result with image block(s)"] --> Pipe["installToolOutputPipeline (src/index.ts:357)"]
  Pipe --> Check{"Bytes > image_max_bytes?"}
  Check -->|"Yes"| Arch["ArtifactStore.store(bytes, 'image', ref) -> artifact://image/<sha>"]
  Arch --> Resize["resizeImage() from @earendil-works/pi-coding-agent"]
  Resize --> Inject["Replace block + attach artifact URI note"]
  Check -->|"No"| Inject
  Inject --> Settle["agent_before_settle (src/index.ts:1161)"]
  Settle --> Cap{"Live count > 8 OR bytes > 4 MB?"}
  Cap -->|"No"| Cache["Keep history untouched (prompt cache intact)"]
  Cap -->|"Yes"| Batch["Batch-evict older images keeping newest 2 -> context_edit"]
```

1. **Create `src/context/image-budget.ts` (`[local]`):**
   - `compressToolImages(...)`: accepts tool-result content blocks + `ArtifactStore` + config; when an image block exceeds `image_max_bytes`, stores raw original bytes via `ArtifactStore.store(bytes, "image", sourceRef)` (`src/context/artifacts.ts`) and calls public `resizeImage` from `"@earendil-works/pi-coding-agent"` (`{ maxWidth, maxHeight, maxBytes, jpegQuality }`), falling back cleanly if `resizeImage` returns unresized or fails.
   - `pruneImageHighWater(...)`: scans non-evicted image blocks in chronological order; **only** when count exceeds `image_max_live` (`8`) or total base64/raw bytes exceed `image_total_max_bytes` (`4 * 1024 * 1024`), evicts all older images in one batch leaving `image_keep_recent` (`2`) newest images and appending `artifact://image/<sha>` references when archived.
2. **Wire admission compression & batch pruning into `src/index.ts`:** Update `installToolOutputPipeline` (`src/index.ts:362`) so content containing `type: "image"` blocks is processed even when `text.length === 0`. Call `pruneImageHighWater` inside `agent_before_settle` (`src/index.ts:1161-1163`) alongside `dropRefusedImages`.
3. **Add `ContextConfig` fields & schema parsing:** Extend `ContextConfig` (`src/core/types.ts:273-274`) and `parseContext` (`src/core/config.ts:377-386`) with `image_max_bytes`, `image_max_width`, `image_max_height`, `image_max_live`, `image_total_max_bytes`, and `image_keep_recent` with safe defaults, and register the FR in `docs/PRDs/v1/ROADMAP.md`.

## Acceptance Criteria

- [x] AC-1: Oversized image tool results archive raw bytes via `ArtifactStore` while compressed payload stays under `image_max_bytes`. proof: `pnpm vitest run tests/context-image-budget.spec.ts`
- [x] AC-2: `installToolOutputPipeline` processes image-only `tool_result` outputs even when `text.length === 0`. proof: `pnpm vitest run tests/context-image-budget.spec.ts tests/context-artifacts.test.ts`
- [x] AC-3: History with at most `8` images under `4 MB` triggers zero `context_edit` mutations across turns. proof: `pnpm vitest run tests/context-image-budget.spec.ts`
- [x] AC-4: Crossing `image_max_live` (`8`) or `image_total_max_bytes` (`4 MB`) batch-evicts older images while keeping the newest `2`. proof: `pnpm vitest run tests/context-image-budget.spec.ts tests/context-image-refusal.spec.ts`
- [x] AC-5: `ContextConfig` validates image budget settings via `parseContext` while full suite checks stay green. proof: `pnpm vitest run tests/config.spec.ts && pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Execution Phases

#### Phase 1: Image Budget Config and Compression Helper (`[local]`)
- Extend `ContextConfig` (`src/core/types.ts:273-274`) with image budget fields plus defaults in `parseContext` (`src/core/config.ts:377-386`), implement `compressToolImages` plus `pruneImageHighWater` in `src/context/image-budget.ts` using public `resizeImage` from `"@earendil-works/pi-coding-agent"`, and add `tests/context-image-budget.spec.ts` alongside `tests/config.spec.ts`.
- [x] Phase 1 complete: unit tests prove raw PNG archival, `resizeImage` compression, and zero eviction below high-water marks. proof: `pnpm vitest run tests/context-image-budget.spec.ts tests/config.spec.ts`

#### Phase 2: Tool-Result Admission Pipeline Fix (`[owner]`)
- Update `installToolOutputPipeline` (`src/index.ts:357-371`) so `:362` does not short-circuit when image blocks are present, run `compressToolImages` at admission, and include the original `artifact://image/<sha>` URI in the companion text note.
- [x] Phase 2 complete: empty-text image tool results are archived plus resized before entering live history. proof: `pnpm vitest run tests/context-image-budget.spec.ts tests/context-artifacts.test.ts`

#### Phase 3: Batch High-Water Pruning and Verification (`[owner]`)
- Hook `pruneImageHighWater` into `agent_before_settle` (`src/index.ts:1161-1163`) alongside `dropRefusedImages`, register the FR in `docs/PRDs/v1/ROADMAP.md`, and archive this PRD into `docs/PRDs/v1/done/` once verified.
- [x] Phase 3 complete: high-water plateau eviction preserves the newest 2 images while all project checks pass. proof: `pnpm vitest run tests/context-image-refusal.spec.ts && pnpm build && pnpm test && pnpm typecheck && pnpm lint`

## Verification

- The red run of `pnpm vitest run tests/context-image-budget.spec.ts tests/config.spec.ts` failed all 11 new cases before implementation.
- The image-budget, image-refusal, artifact, and config tests passed. The SDK regression showed that a config without image settings pruned a screenshot under the watermark, then passed with default normalization. Build, typecheck, and lint passed.
- `tests/cli/session-fallback.spec.ts` had four PRD-055 AC-6 failures with zero calls to the quota fallback. The same failures reproduced with the original settlement hook and fixture.
- Image budgets measure base64 payload bytes. Settlement keeps the configured number of newest images even when their payload alone exceeds the high-water mark. Pruning changes projected context only and preserves user attachments in the raw session history.

## Integration Ledger

| Component / File | Lane | Owner | Notes |
| --- | --- | --- | --- |
| `src/core/types.ts` & `src/core/config.ts` | `[local]` | Config parser | Add image budget keys to `ContextConfig` & `parseContext` |
| `src/context/image-budget.ts` | `[local]` | Context module | Archive raw images via `ArtifactStore`; resize with public `resizeImage`; batch high-water prune |
| `src/index.ts` (`installToolOutputPipeline`, `agent_before_settle`) | `[owner]` | Hook runtime | Fix `:362` empty-text image skip; invoke batch high-water prune |
| `docs/PRDs/v1/ROADMAP.md` | `[owner]` | PRD tracking | Register FR for bounded image budget & high-water pruning |

## Non-Goals

- Per-turn sliding-window eviction of images (would bust KV cache on every turn).
- Changing Pi's `image-refusal.ts` error-recovery behavior when a model endpoint rejects vision inputs.

Opus 5.5 high identified repeated eviction when retained images alone exceed the byte cap, a resize result that fits but reports no resize, insufficient tool-result coverage, and missing SDK config validation. The settlement policy preserves the configured recent images. When those images alone exceed the byte cap, the same byte limit applies to older images and the count cap still applies to all images. One turn can accumulate more images before settlement. The regression suites cover real Pi tool results and skip retry backoff for permanent image refusals.

Post-review image budget, image refusal, artifact, and config suites passed 45 tests. The integrated refusal case recovered in two provider requests with the default retry configuration.

The integrated implementation at `a32add1` passed `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The full suite passed 1,298 tests with 12 skipped. [GitHub Actions run 47019924518](https://github.com/jonit-dev/lean-pi/actions/runs/47019924518)
