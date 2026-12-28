import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSearch, SearchError, searchWasmUrl } from "@mayotray/search";
import type { Document, Edit, FacetValue, Query, Snapshot } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { EngineError } from "@mayotray/host";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const wasm = new WebAssembly.Module(loadSearchWasm());
const search = createSearch({ wasm });
const empty = search.init({ ctx }).state;
const upsert = (id: string, values: Partial<Omit<Document, "id">> = {}): Edit =>
  ({ op: "upsert", document: { id, title: "", body: "", tags: "", facets: [], ...values } });
const apply = (state: Snapshot, ...edits: Edit[]) => search.apply({ state, baseTx: state.tx, ctx, edits });
const change = (key: string) => ({ element: { named: { namespace: "mayotray.search", key } } });
const q = (state: Snapshot, query: Query) => search.query({ state, query });

it("loads the packaged asset, advertises the exact ABI, and initializes a sparse empty snapshot", () => {
  assert(searchWasmUrl);
  expect(searchWasmUrl.href).toBe(import.meta.resolve("@mayotray/search/wasm/mayotray_search.wasm"));
  expect(loadSearchWasm()).toEqual(readFileSync(searchWasmUrl));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(Object.fromEntries(WebAssembly.Module.exports(wasm).map(({ name, kind }) => [name, kind]))).toEqual({
    __blood_last_trap_ptr: "function", __wasm_call_ctors: "function", blood_alloc: "function",
    blood_free: "function", mayotray_run: "function", memory: "memory",
  });
  expect(createSearch({ wasm: loadSearchWasm() }).info()).toEqual({
    abi: 1, kit: "mayotray.search", schema: 1, hooks: [],
    capabilities: ["apply", "fork", "init", "query", "transition", "validate"],
  });
  expect(empty).toEqual({
    engine: "mayotray.search/1", schema: 1, tx: "0",
    search_config: { weights: { title: 3, body: 1, tags: 2 }, stopWords: [] },
    search_documents: [],
  });
  expect(q(empty, { text: "" })).toEqual({ tx: "0", total: 0, hits: [], facets: [] });
  expect(() => createSearch({ wasm: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) })).toThrow(EngineError);
});

it("ranks weighted fields, uses UTF-8 ID ties, and reports exact byte and scalar highlights", () => {
  const { state } = apply(empty,
    upsert("title", { title: "Alpha", body: "noise", tags: "noise" }),
    upsert("body", { title: "Noise", body: "alpha", tags: "noise" }),
    upsert("𐀀", { title: "same" }),
    upsert("\uE000", { title: "same" }),
    upsert("spans", { title: "é 😀 Alpha", body: "alpha, alpha", tags: "alpha" }),
    upsert("other", { title: "alpine" }),
  );
  const exact = q(state, { text: "ALPHA" });
  const byId = new Map(exact.hits.map(hit => [hit.id, hit]));
  expect(exact.total).toBe(3);
  expect(byId.get("title")!.score).toBeGreaterThan(byId.get("body")!.score);
  expect(byId.get("body")!.score).toBeGreaterThan(0);
  expect(byId.get("spans")!.highlights).toEqual([
    { field: "title", byteStart: 8, byteEnd: 13, charStart: 4, charEnd: 9 },
    { field: "body", byteStart: 0, byteEnd: 5, charStart: 0, charEnd: 5 },
    { field: "body", byteStart: 7, byteEnd: 12, charStart: 7, charEnd: 12 },
    { field: "tags", byteStart: 0, byteEnd: 5, charStart: 0, charEnd: 5 },
  ]);
  const ties = q(state, { text: "same" });
  expect(ties.hits.map(hit => hit.id)).toEqual(["\uE000", "𐀀"]);
  expect(ties.hits[0]?.score).toBe(ties.hits[1]?.score);
  expect(q(state, { text: "alp", mode: "prefix" }).total).toBe(4);
  expect(q(state, { text: "alp" }).total).toBe(0);
  expect(q(state, { text: "alpine alpha" }).total).toBe(4);
});

it("pins a one-term integer score, the phrase boost, and the longest source prefix", () => {
  const single = apply(empty, upsert("a", { title: "Alpha" }), upsert("b", { title: "Noise" })).state;
  expect(q(single, { text: "alpha" }).hits[0]?.score).toBe(2_079_441);
  expect(q(single, { text: "a al", mode: "prefix" }).hits[0]?.highlights).toEqual([
    { field: "title", byteStart: 0, byteEnd: 2, charStart: 0, charEnd: 2 },
  ]);
  const unicode = apply(empty, upsert("cafe", { title: "😀 Café" })).state;
  expect(q(unicode, { text: "CAFÉ" }).hits).toEqual([{
    id: "cafe", score: 863_046, highlights: [{ field: "title", byteStart: 5, byteEnd: 10, charStart: 2, charEnd: 6 }],
  }]);
  expect(q(unicode, { text: "CAFE\u0301" }).total).toBe(0);
  const phrase = apply(empty,
    upsert("a", { title: "alpha, and beta" }),
    upsert("b", { title: "alpha or beta" }),
    { op: "configure", config: { weights: { title: 3, body: 1, tags: 2 }, stopWords: ["and", "or"] } },
  ).state;
  const result = q(phrase, { text: "alpha and beta" });
  expect(result.hits.map(hit => hit.id)).toEqual(["a", "b"]);
  expect(result.hits[0]!.score - result.hits[1]!.score).toBe(750_000);
});

it("computes typed facets after filtering and before paging", () => {
  const values: FacetValue[] = [
    { kind: "bool", value: true },
    { kind: "i64", value: "10" },
    { kind: "i64", value: "-9223372036854775808" },
    { kind: "keyword", value: "x" },
    { kind: "string", value: "x" },
    { kind: "i64", value: "2" },
    { kind: "bool", value: false },
  ];
  const { state } = apply(empty, ...values.map((value, i) => upsert(`d${i}`, {
    title: i === 6 ? "Other" : "Alpha",
    facets: [{ name: "status", value: { kind: "keyword", value: i === 5 ? "hidden" : "open" } }, { name: "rank", value }],
  })));
  const buckets = (indices: number[]) => indices.map(index => ({ value: values[index], count: 1 }));
  expect(state.search_documents[0]?.facets.map(({ name }) => name)).toEqual(["rank", "status"]);
  expect(q(state, { text: "", facets: ["rank"] }).facets[0]?.buckets).toEqual(buckets([4, 3, 2, 5, 1, 6, 0]));
  const paged = q(state, { text: "alpha", offset: 1, limit: 1, facets: ["status", "rank"], filter: {
    op: "and", filters: [
      { op: "or", filters: [
        { op: "range", name: "rank", min: "-9223372036854775808", max: "2" },
        { op: "in", name: "rank", values: [{ kind: "string", value: "x" }, { kind: "bool", value: false }] },
      ] },
      { op: "not", filter: { op: "eq", name: "status", value: { kind: "keyword", value: "hidden" } } },
    ],
  } });
  expect(paged).toMatchObject({
    tx: "1", total: 2, hits: [{ id: "d4" }], facets: [
      { name: "rank", buckets: buckets([4, 2]) },
      { name: "status", buckets: [{ value: { kind: "keyword", value: "open" }, count: 2 }] },
    ],
  });
  expect(q(state, { text: "alpha", limit: 0, facets: ["missing"] })).toEqual({
    tx: "1", total: 6, hits: [], facets: [{ name: "missing", buckets: [] }],
  });
});

it("normalizes stop words, distinguishes lexical emptiness, and emits forward mutation diffs", () => {
  const { state, diff } = apply(empty, upsert("note", { title: "the alpha" }), {
    op: "configure", config: { weights: { title: 3, body: 1, tags: 2 }, stopWords: ["THE", "And"] },
  });
  expect(state.search_config.stopWords).toEqual(["and", "the"]);
  expect(diff).toMatchObject({ v: 1, baseTx: "0", tx: "1", recomputedDependents: [] });
  expect(diff.changedInputs).toEqual(expect.arrayContaining([change("config"), change("document/note")]));
  expect(diff.changedInputs).toHaveLength(2);
  expect(q(state, { text: "the AND" }).total).toBe(0);
  expect(q(state, { text: " ... !" }).total).toBe(1);
  expect(q(state, { text: "the alpha" }).total).toBe(1);
  const removed = apply(state, { op: "delete", id: "note" });
  expect(removed.diff.changedInputs).toEqual([change("document/note")]);
  expect(search.validate({ state: removed.state })).toEqual({ tx: "2" });
  expect(q(removed.state, { text: "alpha" }).total).toBe(0);
  expect(search.fork({ state }).state).toEqual({ ...state, tx: "0" });
  const restored = search.transition({ state: removed.state, ctx, baseTx: "2", target: state });
  expect(restored.state).toEqual({ ...state, tx: "3" });
  expect(restored.diff.changedInputs).toEqual([change("document/note")]);
  expect(state.search_documents).toHaveLength(1);
});

it("rejects malformed requests without coercion and preserves typed refusal details", () => {
  expect(() => q(empty, { text: "", filter: { op: "range", name: "rank", min: "-0" } })).toThrow(
    expect.objectContaining({ code: "InvalidRequest" }),
  );
  expect(() => q(empty, { text: "", limit: 1.5 })).toThrow(SearchError);
  expect(() => q(empty, { text: "", limit: 101 })).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
  expect(() => q(empty, { text: "", facets: ["duplicate", "duplicate"] })).toThrow(SearchError);
  expect(() => q(empty, { text: "", unknown: true } as never)).toThrow(SearchError);
  expect(() => search.query({ state: empty, query: { text: "" }, op: "info" } as never)).toThrow(SearchError);
  expect(() => search.query({ state: empty, get query(): never { throw new Error("do not evaluate"); } })).toThrow(SearchError);
  expect(() => search.validate({ state: { ...empty, engine: "other" } as never })).toThrow(
    expect.objectContaining({ code: "EngineMismatch" }),
  );
  expect(() => search.apply({ state: empty, ctx, baseTx: "1", edits: [upsert("a")] })).toThrow(
    expect.objectContaining({ code: "Conflict", details: { headTx: "0" } }),
  );
});
