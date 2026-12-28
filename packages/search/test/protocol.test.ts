import { canonical, encodeSortableKey } from "@mayotray/host";
import { expect, it } from "vitest";
import { documentFromResolvedDoc } from "../src/projections.js";
import { mutationDiff, queryResult, snapshot } from "../src/protocol.js";
import { fromRows, toRows } from "../src/rows.js";
import type { QueryResult, Snapshot } from "../src/types.js";

const state: Snapshot = {
  engine: "mayotray.search/1", schema: 1, tx: "9007199254740993",
  search_config: { weights: { title: 3, body: 1, tags: 2 }, stopWords: ["and", "the"] },
  search_documents: ['"', "a", "a/b", "\uE000", "𐀀"].map(id => ({
    id, title: id, body: "", tags: "",
    facets: [
      { name: "\uE000", value: { kind: "i64", value: "-9223372036854775808" } },
      { name: "𐀀", value: { kind: "bool", value: false } },
    ],
  })),
};

it("round-trips sparse canonical rows in UTF-8 order and refuses corrupt storage", () => {
  const rows = toRows(state);
  const docs = rows.filter(({ relation }) => relation === "document");
  expect(rows).toHaveLength(7);
  expect(docs.map(row => row.key)).toEqual(docs.map(row => row.key).sort());
  expect(docs[0]?.key).toBe(encodeSortableKey([{ kind: "str", value: '"' }]));
  expect(canonical(fromRows(rows.toReversed()))).toBe(canonical(state));
  const first = docs[0]!;
  for (const invalid of [
    [...rows, first], [...rows, rows[0]!], rows.filter(row => row.relation !== "config"),
    [{ ...first, key: '"01620000"' }, ...rows], [{ ...first, relation: "extra" }, ...rows],
    [{ ...first, body: " " + first.body }, ...rows],
  ]) {
    expect(() => fromRows(invalid)).toThrow(expect.objectContaining({ code: "CorruptHistory" }));
  }
});

it("checks ordered snapshots and exact query and diff reply fields without tokenizing", () => {
  expect(snapshot(state)).toBe(true);
  expect(snapshot({ ...state, search_documents: state.search_documents.toReversed() })).toBe(false);
  const first = state.search_documents[0]!;
  expect(snapshot({ ...state, search_documents: [{ ...first, index: [] }] })).toBe(false);
  expect(snapshot({ ...state, search_documents: [{ ...first, facets: first.facets.toReversed() }] })).toBe(false);
  expect(snapshot({ ...state, search_config: { ...state.search_config, stopWords: ["the", "and"] } })).toBe(false);
  const result: QueryResult = {
    tx: state.tx, total: 1, facets: [{ name: "n", buckets: [{ value: { kind: "i64", value: "9223372036854775807" }, count: 1 }] }],
    hits: [{ id: "a", score: 1, highlights: [{ field: "title", byteStart: 1, byteEnd: 3, charStart: 1, charEnd: 2 }] }],
  };
  expect(queryResult(result)).toBe(true);
  expect(queryResult({ ...result, tx: "01" })).toBe(false);
  expect(queryResult({ ...result, total: 0 })).toBe(false);
  expect(queryResult({ ...result, hits: [{ ...result.hits[0], score: 0.1 }] })).toBe(false);
  expect(queryResult({ ...result, facets: [{ name: "n", buckets: [{ value: { kind: "i64", value: "9223372036854775808" }, count: 1 }] }] })).toBe(false);
  const changed = { element: { named: { namespace: "mayotray.search", key: "document/a" } } };
  const diff = { v: 1, baseTx: "9007199254740992", tx: state.tx, changedInputs: [changed], recomputedDependents: [] };
  expect(mutationDiff(diff)).toBe(true);
  expect(mutationDiff({ ...diff, changedInputs: [changed, changed] })).toBe(false);
  const configChange = { element: { named: { namespace: "mayotray.search", key: "config" } } };
  expect(mutationDiff({ ...diff, changedInputs: [configChange, changed] })).toBe(true);
  expect(mutationDiff({ ...diff, changedInputs: [changed, configChange] })).toBe(false);
  expect(mutationDiff({ ...diff, recomputedDependents: [changed] })).toBe(false);
});

it("projects published text from a structural resolved artifact, not its provenance or IDs", () => {
  const artifact = {
    tx: "4", root: { title: "Annual report", theme: [{ key: "accent", value: "red" }] },
    nodes: [{ id: "private-node", title: "Totals", blocks: [{ id: "private-block", kind: "paragraph", rows: [
      [{ text: "Revenue: " }, { text: "USD 7.00", provenance: { sourceDoc: "private-ledger" } }],
      [{ text: "Pending" }],
    ] }, { kind: "table", rows: [[{ text: "Forecast" }, { text: "USD 9.00" }]] }] }],
  };
  expect(documentFromResolvedDoc("report", artifact, { tags: "annual" })).toEqual({
    id: "report", title: "Annual report", body: "Totals\nRevenue: USD 7.00\nPending\nForecast USD 9.00", tags: "annual", facets: [],
  });
});
