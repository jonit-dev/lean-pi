# Context engine

**Plane:** context · **Entry symbol:** `assemble()` · **Spec:** PRD-014

The single place a provider request is built. Three layers, and order is the
cache strategy (`ROADMAP §22`): dynamic content strictly last, so the cacheable
prefix is maximal.

## Layers

```mermaid
flowchart TD
  subgraph Static["STATIC — byte-identical every turn"]
    S1["Ponytail prefix<br/>buildStaticPrefix()"]
    S2["tool protocol<br/>baseline tool names"]
  end
  subgraph Semi["SEMI-STABLE — fixed for the task"]
    T1["project instructions"]
    T2["selected skill bodies"]
    T3["selected MCP schemas"]
    T4["contract as YAML"]
  end
  subgraph Vol["VOLATILE — this turn only"]
    U1["working state"]
    U2["diff, current failure, evidence"]
  end
  Static --> Semi --> Vol
```

Each block is content-hashed; a repeated block is emitted as its existing
`artifact://` reference rather than a second copy.

## The artifact store

`src/context/artifacts.ts` is the reversibility mechanism under all of this:
anything over `context.artifact_threshold_bytes` becomes a reference, and the
`artifact` tool (the one tool beyond the five baseline names) expands it.
`ArtifactNotFoundError` is the only failure mode.

## Image budgets

Tool results with an image above `context.image_max_bytes` (512 KiB of
base64 by default) store the original tool-result bytes under
`artifact://image/<sha256>`. Pi resizes the inline image to fit
`context.image_max_width` and `context.image_max_height` (1600 px each)
and the byte limit. If it cannot fit the image, the result carries the
artifact reference alone. The original binary file is under
`.leanpi/artifacts/<session-id>/artifacts/image/<sha256>`.

At settlement, more than `context.image_max_live` (8) live images or
`context.image_total_max_bytes` (4 MiB of base64) triggers one batch of
context edits. The batch keeps the newest `context.image_keep_recent`
images (2). If those newest images alone exceed the byte watermark, the
same byte watermark applies to the older images, and the count trigger
still applies to all live images. A single turn can exceed these
watermarks while receiving tool results. The settlement edits preserve
text and artifact references. User attachments are
unmodified at admission, and the original session entries remain
available after their older images leave model context.

## Modules

| Module | Owns |
| --- | --- |
| `src/context/prompt.ts` | `assemble()`, `withoutSkillCatalog()` — the one request builder |
| `src/context/artifacts.ts` | `createArtifactStore()`, dedup and expansion |
| `src/context/working-state.ts` | `buildWorkingState()`, `serializeWorkingState()`, `WorkingStateSources` provider port |
| `src/context/excerpt.ts` | `buildExcerpt()`, `buildSnippet()` — byte-bounded excerpts |
| `src/context/compaction.ts` | `compact()` — context compaction, recorded |

## State/context JEV sites

`context.retention_relevance` (`RETENTION_SITE_ID`) and the RTK policy site; the
governor's sites live in [exploration](./exploration-governor.md).

## Read more

- [Architecture §8](../architecture/README.md), [Cost strategies §2](../architecture/cost-strategies.md)
- [Skill disclosure](./skill-disclosure.md), [MCP disclosure](./mcp-disclosure.md), [Exploration governor](./exploration-governor.md), [RTK reduction](./rtk-reduction.md)
