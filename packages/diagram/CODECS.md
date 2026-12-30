# Diagram boundary codecs

`@mayotray/diagram/codecs` is an optional, synchronous, browser-safe entry point. It needs no DOM, layout library, Wasm loader or external renderer.

```ts
import type { DiagramState } from "@mayotray/diagram";
import { fromMermaid, toMermaid, toSvg } from "@mayotray/diagram/codecs";

function exportDiagram(state: DiagramState) {
  const svg = toSvg(state);
  const mermaid = toMermaid(state);
  const edits = fromMermaid(mermaid);
  return { svg, mermaid, edits };
}
```

Use a validated native snapshot for export. Apply the imported edits as one batch to an **empty** diagram, or preview them first. They add nodes, connect edges and create groups, each in ASCII ID order. An empty flowchart returns `[]`. Parsing does not guarantee a routable layout: handle engine refusals before publishing.

## JSON: measured scene

`toSceneJson(state): string` returns the canonical native snapshot, including
geometry, transaction and context. To load it again, use `parseCanonical`
from `@mayotray/host` and validate the snapshot with the engine.

## SVG: measured presentation

`toSvg(state): string` draws the supplied boxes and polylines without reflow. It fits the viewBox to the scene, including negative coordinates and outlying bends, with 24 px of padding on all sides. The empty scene has a 48 × 48 viewport. Labels use 14 px monospace type with an explicit 8 px advance per cell. Group titles start 16 px inside a 32 px header. Arrowheads point along the final segment.

Widths sum Blood 0.0.28 `std.text.char_width` (Unicode 18.0.0) per scalar: 0 cells for combining marks and joiners, 2 for wide/fullwidth characters and default emoji, 1 for ordinary letters including accented Latin. This is a deterministic estimate, not shaping or normalization; a joined sequence can occupy several cells. The build verifies `src/widths.ts` against all non-ASCII label scalars in the pinned standard library. From `packages/diagram`, run `node scripts/label-widths.mjs --write` to regenerate and `node scripts/label-widths.mjs` to check without writing.

The standalone SVG escapes label text and uses presentation attributes, not scripts, external assets or document-global IDs. `data-node-id`, `data-edge-id`, `data-group-id` and optional `data-entity-id` identify rows. Treat the SVG as an export, not an editable snapshot.

## Mermaid: semantic exchange

### Canonical export

`toMermaid(state): string` writes a `flowchart LR` using named edge syntax. Its format stays strict:

```mermaid
flowchart LR
  subgraph g_editorial ["Editorial"]
    n_draft["Draft"]
    %% entity n_draft document:42
    n_review["Review"]
  end
  n_publish["Publish"]
  n_draft e_submit@--> n_review
  n_review e_accept@-->|"approved"| n_publish
  %% entity e_accept decision:7
```

- Use the header above, one statement per line, LF or CRLF. Indentation and blank lines after the header are optional. Use the shown spacing within statements.
- Prefix node, edge and group IDs with `n_`, `e_` and `g_`. Letters and digits are literal. Encode `-`, `.`, `:` and `_` as `_45`, `_46`, `_58` and `_95`, respectively. For example `a:b` becomes `n_a_58b`. This keeps IDs distinct even when a node and an edge share the same native ID.
- Declare every node once as a quoted rectangle. A nonempty `subgraph … end` contains its member declarations; groups cannot overlap or nest. Put edges outside groups, after their endpoints. Each arrow needs a unique edge ID, including parallel arrows. Omit `|"label"|` for an unlabeled edge.
- Quote labels with `"`. Encode `"`, `#`, `%`, `$`, `&`, `<`, `>`, backslash, backtick and `|` with Mermaid decimal escapes (`#34;`, `#35;`, etc.). Use `#32;` for a space at either end or immediately before another space. All other characters are literal. Quoted labels on canonical aliases require the canonical spellings.
- An optional `%% entity <alias> <entityId>` line immediately after a node or edge attaches its native entity ID verbatim. The alias must match. These comments are the **only** metadata. Keep them when editing: removing a comment removes that link. All topology, labels, IDs and memberships are in editable Mermaid statements.

### Import and losses

Choose how to handle Mermaid features that a diagram cannot store:

- `fromMermaid(text, { mode: "strict" })` returns `DiagramEdit[]` and refuses any loss. The error lists every loss in `details.losses`.
- `fromMermaid(text, { mode: "partial" })` returns `{ edits, losses }`. `{ report: true }` is the same.
- `fromMermaid(text)` returns the edits without reporting losses. Prefer an explicit mode for text you did not export yourself.

Each loss gives a `code`, one-based source `line` and `detail`. Canonical output reimports without losses. Import also accepts this broader, line-oriented subset:

- `flowchart` or `graph` with `LR`, `TD`, `TB`, `BT` or `RL`. Non-`LR` directions report `NormalizedDirection`; edges keep their source and target.
- Plain IDs and inline `A[Draft]`, `B(Review)`, `C([Start])`, `D{Ready?}` and `E((Done))`. Labels may be quoted. Nonrectangular shapes, including `A[(Data)]` and `A[/Input/]`, report `FlattenedShape` and become rectangles. Simple `@{ shape: ... }` annotations accept `rect`, `diam`, `round`, `stadium` and `circle`.
- Bare endpoints such as `A --> B` initially use the ID as label. An explicit declaration may supply the label later. `A -->|yes| B`, `A -- yes --> B`, chained arrows and named edges are supported. Unnamed arrows receive `e1`, `e2`, … in encounter order, skipping all explicit edge IDs.
- IDs such as `n_user` or `g_my_team` are kept as written in hand-authored text. `n_`, `e_` and `g_` are decoded as aliases only when the first node statement is a canonical declaration on its own line, such as `n_draft["Draft"]`. A hand-written document that starts exactly that way is indistinguishable from an export, so its prefixes are decoded too; an ID that then collides or cannot be decoded is refused. In decoded documents, node aliases require declarations.
- Flat `subgraph id [title]` blocks, with an optional title, and an optional trailing semicolon per statement. Ordinary `%%` comments are ignored; `%% entity` is reserved for the metadata above.
- One leading `---`-delimited YAML block (`IgnoredFrontmatter`), `%%{…}%%` directives (`IgnoredDirective`), `classDef`, `class`, `style`, `linkStyle` and `:::name` decorations (`IgnoredStyle`) are skipped, never executed.

Mermaid does **not** preserve coordinates, route points, manual placement, transaction IDs or execution context. Keep native snapshots and diffs for exact replay. Individual viewers may have lower size limits or different typography and routing.

## Limits and trust boundary

Input is at most 512 KiB of UTF-8 and 4,096 lines (LF or CRLF), with at most 128 nodes, 256 edges and 32 groups. Native IDs contain 1–64 characters from `[A-Za-z0-9_.:-]`; nonempty labels contain 1–128 UTF-8 bytes. Labels disallow controls, line and paragraph separators, unpaired surrogates, U+FFFE and U+FFFF. ID and label limits apply after decoding.

Malformed or unsupported input throws a `DiagramError` rather than returning partial edits: `InvalidRequest`, with the one-based `details.line` for syntax, or `LimitExceeded` with `details.reason`, `observed` and `limit` for oversized text. Examples include missing endpoints, conflicting declarations, duplicate edge IDs, nested groups, click actions and other diagram families. The parser does not evaluate input. Validate snapshots with the engine: the codecs check fields needed for exchange, not geometry collisions, history or authorization. Both outputs expose IDs and entity references; apply the host's disclosure policy before sharing them.
