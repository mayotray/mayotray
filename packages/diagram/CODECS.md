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

`toSvg(state): string` draws the supplied boxes and polylines without reflow. It fits the viewBox to the scene, including negative coordinates and outlying bends, with 24 px of padding on all sides. The empty scene has a 48 × 48 viewport. Labels use 14 px monospace type with an explicit 8 px advance per character. Group titles start 16 px inside a 32 px header. Arrowheads point along the final segment.

The standalone SVG escapes label text and uses presentation attributes, not scripts, external assets or document-global IDs. `data-node-id`, `data-edge-id`, `data-group-id` and optional `data-entity-id` identify rows. Treat the SVG as an export, not an editable snapshot.

## Mermaid: semantic exchange

`toMermaid(state): string` writes a `flowchart LR` using Mermaid's named edge syntax. `fromMermaid(text): DiagramEdit[]` reads this **strict subset**, not arbitrary Mermaid. For example:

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
- Quote labels with `"`. Encode `"`, `#`, `%`, `$`, `&`, `<`, `>`, backslash, backtick and `|` with Mermaid decimal escapes (`#34;`, `#35;`, etc.). Use `#32;` for a space at either end or immediately before another space. All other characters are literal. Only the canonical spellings are accepted.
- An optional `%% entity <alias> <entityId>` line immediately after a node or edge attaches its native entity ID verbatim. The alias must match. These comments are the **only** metadata. Keep them when editing: removing a comment removes that link. All topology, labels, IDs and memberships are in editable Mermaid statements.

Mermaid preserves semantics, **not** coordinates, route points, manual placement, transaction IDs or execution context. Keep native snapshots and diffs for exact replay. Individual Mermaid viewers may have lower size limits or different typography and routing.

## Limits and trust boundary

Input is ASCII, at most 512 KiB and 1,024 lines, with at most 128 nodes, 256 edges and 32 groups. Native IDs contain 1–64 characters from `[A-Za-z0-9_.:-]`; nonempty labels contain 1–64 printable ASCII characters. Limits on IDs and labels apply after decoding.

Malformed or unsupported input throws rather than returning partial edits. Examples include unnamed arrows, missing endpoints, duplicate IDs, alternate shapes, nested groups, directives, styles, links and unknown comments. The parser does not evaluate input. Validate snapshots with the engine: the codecs check fields needed for exchange, not geometry collisions, history or authorization. Both outputs expose IDs and entity references; apply the host's disclosure policy before sharing them.
