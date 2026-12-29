# @mayotray/search

Search a bounded collection of documents with deterministic integer ranking, typed facet filters, and highlights. The zero-import Wasm engine takes a snapshot; it does not access upstream systems or persist an index. The SDK supports both caller-owned snapshots and durable, revision-addressed history.

**Role:** Search is a primitive (`kind: "primitive"` in the MIT npm package manifest) for ranking and faceting explicit document collections. It is distinct from `@mayotray/cloudflare/search`, the SQLite FTS projection helper.

After npm publication, install the SDK with `npm install @mayotray/search`.
The source projection examples also import types from `@mayotray/table` and
`@mayotray/doc`; add those packages when typechecking the examples.

## Search your first snapshot

```ts
import { createSearch } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";

const search = createSearch({ wasm: loadSearchWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state: empty } = search.init({ ctx });

const { state } = search.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [{
    op: "upsert",
    document: {
      id: "part-042",
      title: "Bearing assembly",
      body: "Révision 🔧 Marine replacement guide",
      tags: "parts maintenance",
      facets: [
        { name: "category", value: { kind: "keyword", value: "Parts" } },
        { name: "stock", value: { kind: "i64", value: "9007199254740993" } },
      ],
    },
  }],
});

const result = search.query({
  state,
  query: {
    text: "mar",
    mode: "prefix",
    filter: { op: "range", name: "stock", min: "1" },
    facets: ["category"],
  },
});
console.log(result.total, result.hits[0]?.id); // 1, "part-042"
```

The browser/worker root has no filesystem or network calls. Serve `@mayotray/search/wasm/mayotray_search.wasm` as a static asset and pass the fetched bytes or a compiled `WebAssembly.Module` to `createSearch`. `searchWasmUrl` identifies the package-relative asset where the loader supports that resolution. The separate `/node` entry point reads the installed file for Node and Bun.

## Query and mutation contract

- Supply all document fields, using `""` for empty title/body/tags and `[]` for no facets. Use `upsert` to replace a document by ID, `delete` to remove it, and `configure` to replace weights and stop words. Default title/body/tags weights are 3/1/2; the stop list defaults to empty.
- The tokenizer reads maximal runs of Unicode alphanumeric scalars using Blood 0.0.26 and applies simple lowercase. There is no locale folding, Unicode normalization, or stemming. Exact mode matches complete terms and prefix mode matches token prefixes. Terms are ORed and configured stop words are excluded from term matching. Empty, whitespace-only, or punctuation-only text matches all documents, subject to the filter. Text that tokenizes only to stop words matches none. Integer scores rank descending; equal scores break by canonical UTF-8 document ID. Scores are not probabilities.
- `eq` and `in` compare tagged values without coercion. `string` and `keyword` are distinct tags even for the same text. `range` applies to `i64` facets with inclusive bounds; decimal strings preserve values outside JavaScript's safe integer range. Compose predicates with `and`, `or`, and `not`.
- `limit` and `offset` default to `20` and `0`. `total` and facet counts reflect the matched, filtered set **before** paging. Facets sort by UTF-8 name, with an empty list when a requested name has no buckets. Buckets sort by tag (`string`, `keyword`, `i64`, `bool`) and then by UTF-8 text, signed integer, or `false`/`true`, respectively.
- Highlights refer to the original text, in title/body/tags order and token order within each field. Exact matches highlight the whole token; prefix matches highlight the longest matching source prefix. `byteStart`/`byteEnd` are UTF-8 offsets; `charStart`/`charEnd` count Unicode scalars. Both are half-open. Use `Array.from(fieldText).slice(charStart, charEnd).join("")` to extract a scalar span in JavaScript; do not pass scalar offsets to `String.prototype.slice` or insert raw text as HTML.
- The canonical `mayotray.search/1` snapshot has schema 1, a decimal-string transaction, a normalized and sorted config stop list, and documents/facets in strict UTF-8 key order. The mutation diff emits `mayotray.search` selectors `config` and `document/<id>` for changed inputs. Keep the snapshot returned by the engine, rather than serializing a custom index or reimplementing its ranking in JavaScript.
- Stateless refusals surface as `SearchError`; `Conflict` includes `details.headTx`. `LimitExceeded` identifies the binding budget in `details`, for example `{ reason: "sourceBytes", observed: 1572865, limit: 1572864 }`. Streaming checks report the first disallowed count. The SDK also accepts older engines' empty limit details. An invalid engine reply is an `EngineError`. Durable calls can also fail for host authorization, history, or storage reasons.

### Page highlights and extract a bounded snippet

`highlightOffset` skips matches **within each hit**, starting at zero. `maxHighlightsPerDoc` defaults to 32; `maxHighlights` defaults to 1,024 across the returned hit page. Hits consume the page budget in rank order. Exhaustion leaves later hits in place with empty highlight lists. Either cap can be zero to request scores and counts alone. These controls do not affect matching, scoring, `total`, or facets.

`hit.highlightsOmitted` counts matching spans outside the returned window, including the skipped prefix; `result.highlightsOmitted` sums that count over the returned hits only. The fields are absent when zero, so complete results retain their original v1 shape. Setting both caps to 16,384 reproduces the previous full spans for pages that fit the old limit.

To fetch more matches for a specific hit, keep the same snapshot and query, set `offset` to its zero-based rank and `limit` to 1, then advance `highlightOffset` by the number of spans received. For durable queries, pin `at` to the first result's `tx`. For example, using the snapshot above:

```ts
const spec = { text: "mar", mode: "prefix", offset: 0, limit: 1, maxHighlightsPerDoc: 8 } as const;
let highlightOffset = 0;
for (;;) {
  const [hit] = search.query({ state, query: { ...spec, highlightOffset } }).hits;
  if (!hit?.highlights.length) break;
  const doc = state.search_documents.find(item => item.id === hit.id)!;
  for (const span of hit.highlights) {
    const start = Math.max(0, span.charStart - 20);
    const snippet = Array.from(doc[span.field]).slice(start, start + 80).join("");
    console.log(snippet);
  }
  const count = hit.highlights.length + (hit.highlightsOmitted ?? 0);
  highlightOffset += hit.highlights.length;
  if (highlightOffset >= count) break;
}
```

The engine returns offsets, not duplicate source text. The example limits each plain-text snippet to 80 Unicode scalars.

### Ranking and limits (schema 1)

Search scores each unique active query term once per field. It computes document frequencies and field length sums over the whole snapshot, before applying a query filter. For a term with frequency `tf > 0` in a field of length `len`, with aggregate length `sumLen` for that field and `N` documents, the contribution before field weight is:

```text
idfMicro = floor(log_fixed(2 × (N + 1) / (2 × df + 1)) / 1000)
contribution = floor(idfMicro × 22 × tf × sumLen / (10 × tf × sumLen + 3 × sumLen + 9 × len × N))
```

`df` counts matching documents and `log_fixed` is the engine's fixed-point natural log scaled by 10⁹. If the query contains at least two non-stop tokens (including repetitions), its complete token sequence can also match adjacently in a field, ignoring separators but requiring any query stop words in sequence. Each matching field gets a 250,000 micro-point phrase boost before multiplying by its weight. Field weights are integers from 1 to 32.

| Input or output | Limit |
| --- | --- |
| Snapshot and edits | 4,096 documents or edits; 1.5 MiB aggregate raw document bytes, 3 MiB encoded snapshot |
| Document and facets | 8,192 bytes across document ID, text and facet names/values; 128 bytes for an ID or facet name (no ASCII controls); 512 bytes for a textual facet value; 16 facets per document, 32,768 per snapshot |
| Query | 1,024 bytes and 16 lexical tokens; 16 distinct requested facet names; 8 nested filter levels, 64 filter nodes, and 64 values in `in` |
| Config | 128 stop words, up to 128 bytes each, normalized and deduplicated |
| Results | `limit` from 0 to 100; `offset` and `highlightOffset` are unsigned 32-bit integers; `maxHighlightsPerDoc` and `maxHighlights` each accept 0 to 16,384 |
| ABI | 8 MiB per frame, 500,000 input JSON nodes, depth 32 |

Text limits count UTF-8 bytes. Source bytes include IDs, title/body/tags, facet names and raw facet values (decimal text for `i64`, one byte for `bool`). Escaping and metadata count toward `snapshotBytes`, not `sourceBytes`; either can bind first. The durable host can impose additional limits.

## Durable history and source projections

`createDurableSearch({ wasm, store })` is a `@mayotray/host` wrapper. Provide `doc`, `actor`, `brain`, `storage`, `authorize`, and `sampleContext` in `store`; `build`, `requireBuild`, `archive`, and `resolveKit` are optional. `create({ requestId })` initializes a history. `apply({ requestId, baseTx, edits })` writes a forward revision; retries must keep the same request ID and exact input. Use `query({ query, at })` and `snapshot({ at })` to read a retained transaction, or omit `at` for head. Use `fork`, `revertTo`, and `reexecute` with their host semantics; a revert creates a new revision, it does not rewind sources.

For strict build provenance, pass `wasm: compileBuild(bytes)` using `compileBuild` from `@mayotray/host`, and set `store.requireBuild: true`. This lets the host bind commits to the supplied Wasm bytes and resolve historical builds for detached reexecution.

The host stores metadata, configuration, and one row per document. It does not store token indexes, match results, or empty posting lists. Storage, synchronization, and access policy belong outside the engine. Before sharing an index, project and authorize its contents for the intended reader: query filters are not access control.

## Tool descriptors

`@mayotray/search/tools.json` is a data-only JSON export. Reading it does not load the SDK, Wasm, or any runtime dependency. The host resolves and authorizes a snapshot or history selector before calling the existing SDK. The descriptor names are not SDK methods.

- `inspect` reads index counts and bounded document summaries from the snapshot. `audit` calls `search.validate` and checks optional supplied queries with `search.query` at a native hit limit of zero. A valid query with zero matches is not a finding.
- `query` and `trace` use top-level `skip` and `limit`. For windows larger than the native 100-hit ceiling, issue successive `search.query` calls against the same snapshot. `maxHighlights` applies per native call; sum `highlightsOmitted` across those calls for the report. The `query` report keeps native hits and facet buckets and applies the same `skip`/`limit` separately to each facet's bucket list. A `trace` result of `notInWindow` makes no claim about other pages or per-term score attribution.
- `impact` compares the supplied queries before and after a detached `search.apply` of the selected configuration or document edit. Native query `limit`/`offset` select the hit window for each comparison; the outer `limit`/`skip` page the change rows. Hit ranks are zero-based, and a null hit means not present in that window. Facet changes count the full matched set for each supplied query.
- `preview` calls `search.apply` with the source snapshot's `tx` as `baseTx` and the supplied context. It returns the full native `MutationDiff` and the same audit projection on the proposed state without persisting anything.

`total` counts all rows (hits for `query` and `trace`), and `omitted` counts rows outside the page, including skipped rows. Audit `clean` accounts for the whole check, not just the reported page. Domain refusals from SDK calls outside an audit are errors for the host to handle.

## Source projection examples

### Project a public table query

`@mayotray/table` returns either `rows` or `groups`. Guard the result before projecting the public `TableRow` shape, whose values are tagged cell tuples, not dynamic properties:

```ts
import type { QueryResult as TableResult } from "@mayotray/table";
import type { Edit } from "@mayotray/search";

function tableEdits(result: TableResult): Edit[] {
  if (!("rows" in result)) throw new TypeError("Expected table rows, not aggregate groups");
  return result.rows.map(row => {
    const cell = (name: string) => row.cells.find(({ column }) => column === name)?.value;
    const label = cell("label");
    const stock = cell("stock");
    return {
      op: "upsert",
      document: {
        id: row.id,
        title: label?.[0] === "text" ? label[1] : "",
        body: "",
        tags: "table",
        facets: stock?.[0] === "int64" ? [{ name: "stock", value: { kind: "i64", value: stock[1] } }] : [],
      },
    };
  });
}
```

### Project a resolved document or deck

`documentFromResolvedDoc(id, artifact, options?)` takes the structural output of `@mayotray/doc`'s `renderResolvedAst`, without importing Doc. It uses the root title, node titles, and resolved row text, preserving the order of parts within each row and separating table cells with spaces. It does not index metadata, provenance, or IDs inside the artifact. Review the resolved text before indexing it, including fallback values and any rendered asset URIs:

```ts
import { documentFromResolvedDoc } from "@mayotray/search";
import type { DurableDoc } from "@mayotray/doc";
import type { Edit } from "@mayotray/search";

async function reportEdit(doc: DurableDoc, at: string): Promise<Edit> {
  const artifact = await doc.renderResolvedAst({ at });
  return {
    op: "upsert",
    document: documentFromResolvedDoc("annual-report", artifact, {
      tags: "reports",
      facets: [{ name: "sourceTx", value: { kind: "keyword", value: at } }],
    }),
  };
}
```

Choose stable document IDs across updates and explicit delete edits for removed sources. Search does not subscribe to tables, link sources, or Doc revisions. Only `@mayotray/host` is required at runtime.

## Install the Blood library

Run from a Blood 0.0.26 consumer once `v0.1.0` is published. With repository access, you can substitute an accessible tag or full commit.

```sh
blood pkg add --path blood/mayotray_search --name mayotray.search github:mayotray/mayotray@v0.1.0
blood pkg fetch && blood check
```

## Trust Boundary

Search deterministically ranks and facets the supplied snapshot; a result is not proof of source freshness, relevance outside that corpus or permission to reveal a hit. The host owns trusted build and commit pins, authenticated authorization, durable storage, source projections and transport.

## Verification

From the built workspace, run `pnpm --filter @mayotray/search test` for the ABI, query, and durable checks. Run `pnpm --filter @mayotray/search test:packed` with Node 24 and Bun 1.4 for the offline install, 1,000-document replay, and browser-target bundle check. The replay compares full canonical query responses (including integer scores and highlights) and persisted history bytes across runtimes; timings on stderr are informational. Set `MAYOTRAY_WORKERD` to the workerd binary to run the same comparison in its isolate.
