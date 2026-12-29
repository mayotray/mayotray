import { readFileSync } from "node:fs";
import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSearch, createSearch } from "@mayotray/search";
import type { Document, Edit, Query, SearchLimitReason, Snapshot } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { expect, it } from "vitest";
import { queryResult } from "../src/protocol.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const wasm = new WebAssembly.Module(loadSearchWasm());
const search = createSearch({ wasm });
const empty = search.init({ ctx }).state;
const upsert = (id: string, body: string, extra: Partial<Document> = {}): Edit =>
  ({ op: "upsert", document: { id, body, title: "", tags: "", facets: [], ...extra } });
const apply = (edits: Edit[], state = empty) => search.apply({ state, baseTx: state.tx, ctx, edits }).state;
const query = (state: Snapshot, query: Query) => search.query({ state, query });
const limited = (fn: () => unknown, reason: SearchLimitReason, observed: number, limit: number) =>
  expect(fn).toThrow(expect.objectContaining({ name: "SearchError", code: "LimitExceeded", details: { reason, observed, limit } }));

it("bounds frequent terms by default and can recover all previously admissible highlights", () => {
  const edits = Array.from({ length: 13 }, (_, i) => upsert(`h${i}`, "alpha ".repeat(1300), { title: "alpha", tags: "alpha" }));
  const state = apply(edits);
  const result = query(state, { text: "alpha", limit: 20 });
  expect(result.total).toBe(13);
  expect(result.hits.map(hit => hit.id)).toEqual(state.search_documents.map(doc => doc.id));
  expect(result.hits.every(hit => hit.highlights.length === 32 && hit.highlightsOmitted === 1270)).toBe(true);
  expect(result.highlightsOmitted).toBe(16_510);
  expect(Buffer.byteLength(canonical(result))).toBeLessThan(32_768);
  const large = query(state, { text: "alpha", limit: 12, maxHighlightsPerDoc: 16_384, maxHighlights: 16_384 });
  expect(large).not.toHaveProperty("highlightsOmitted");
  expect(large.hits.every(hit => hit.highlights.length === 1302 && !("highlightsOmitted" in hit))).toBe(true);
  const dense = apply(Array.from({ length: 33 }, (_, i) => upsert(`${i}`, "x ".repeat(40))));
  const page = query(dense, { text: "x", limit: 100 });
  expect(page.hits.reduce((sum, hit) => sum + hit.highlights.length, 0)).toBe(1024);
  expect(page.hits.at(-1)).toMatchObject({ highlights: [], highlightsOmitted: 40 });
  expect(page.highlightsOmitted).toBe(296);
});

it("pages prefix spans across fields and hits without changing scores, hit order or full-set facets", () => {
  const state = apply(["d", "a", "c", "b"].map(id => upsert(id, "Café—Café", {
    title: "😀 CAFÉ", tags: "café", facets: [{ name: "kind", value: { kind: "keyword", value: "food" } }],
  })));
  const base: Query = { text: "ca café", mode: "prefix", facets: ["kind"], filter: { op: "and", filters: [] } };
  const full = query(state, base);
  const window = { ...base, offset: 1, limit: 3, highlightOffset: 1, maxHighlightsPerDoc: 2, maxHighlights: 3 };
  const result = query(state, window);
  expect(canonical(query(state, window))).toBe(canonical(result));
  expect(result).toMatchObject({ total: 4, facets: full.facets, highlightsOmitted: 9 });
  expect(result.hits.map(({ id, score }) => [id, score])).toEqual(full.hits.slice(1).map(({ id, score }) => [id, score]));
  expect(result.hits.map(hit => hit.highlightsOmitted)).toEqual([2, 3, 4]);
  expect(result.hits[0]!.highlights).toEqual([
    { field: "body", byteStart: 0, byteEnd: 5, charStart: 0, charEnd: 4 },
    { field: "body", byteStart: 8, byteEnd: 13, charStart: 5, charEnd: 9 },
  ]);
  const pages = [0, 2].flatMap(highlightOffset => query(state, { ...window, highlightOffset, limit: 1 }).hits[0]!.highlights);
  expect(pages).toEqual(full.hits[1]!.highlights);
  for (const options of [{ maxHighlights: 0 }, { maxHighlightsPerDoc: 0 }, { highlightOffset: 0xffff_ffff }]) {
    const none = query(state, { ...window, ...options });
    expect(none.highlightsOmitted).toBe(12);
    expect(none.hits.every(hit => !hit.highlights.length && hit.highlightsOmitted === 4)).toBe(true);
  }
  expect(query(state, { ...window, offset: 4 })).toEqual({ tx: "1", total: 4, hits: [], facets: full.facets });
  expect(queryResult({ ...result, highlightsOmitted: 8 })).toBe(false);
  expect(queryResult({ ...full, highlightsOmitted: 0 })).toBe(false);
  expect(queryResult({ ...full, hits: [{ ...full.hits[0], highlightsOmitted: -1 }] })).toBe(false);
});

it("accepts exactly 1.5 MiB of UTF-8 source and refuses the next byte atomically", () => {
  const state = apply(Array.from({ length: 192 }, (_, i) => upsert(`${1000 + i}`, "é".repeat(4094))));
  expect(query(state, { text: "é", mode: "prefix", limit: 1 }).total).toBe(192);
  const before = canonical(state);
  limited(() => apply([upsert("z", "")], state), "sourceBytes", 1_572_865, 1_572_864);
  expect(canonical(state)).toBe(before);
  expect(search.validate({ state })).toEqual({ tx: "1" });
});

it("checks the encoded snapshot budget again when a transition grows its revision", () => {
  const documents: Document[] = Array.from({ length: 65 }, (_, i) =>
    ({ id: `${1000 + i}`, title: "", body: "", tags: "", facets: [] }));
  const target = { ...empty, search_documents: documents };
  let remaining = 3_145_728 - Buffer.byteLength(canonical(target));
  for (const doc of documents) {
    const controls = Math.min(8188, Math.floor(remaining / 6));
    doc.body = "\x01".repeat(controls);
    remaining -= 6 * controls;
  }
  documents.at(-1)!.body += "x".repeat(remaining);
  expect(Buffer.byteLength(canonical(target))).toBe(3_145_728);
  expect(search.validate({ state: target })).toEqual({ tx: "0" });
  limited(() => search.transition({ state: { ...empty, tx: "9" }, baseTx: "9", ctx, target }), "snapshotBytes", 3_145_729, 3_145_728);
  documents.at(-1)!.body += "x";
  limited(() => search.validate({ state: target }), "snapshotBytes", 3_145_729, 3_145_728);
});

it("fits simultaneous facet-bucket and highlight ceilings within ABI reply budgets", () => {
  const names = Array.from({ length: 16 }, (_, i) => `f${10 + i}`);
  const documents: Document[] = Array.from({ length: 2048 }, (_, i) => ({
    id: `d${1000 + i}`, title: "", body: "x ".repeat(164), tags: "",
    facets: names.map(name => ({ name, value: { kind: "keyword", value: `v${i}` } })),
  }));
  const state = { ...empty, search_documents: documents };
  const value = query(state, { text: "x", limit: 100, facets: names, maxHighlights: 16_384, maxHighlightsPerDoc: 16_384 });
  expect(value.facets.reduce((sum, facet) => sum + facet.buckets.length, 0)).toBe(32_768);
  expect(value.hits.reduce((sum, hit) => sum + hit.highlights.length, 0)).toBe(16_384);
  expect(value.highlightsOmitted).toBe(16);
  const nodes = (item: unknown): number => item !== null && typeof item === "object"
    ? 1 + Object.values(item).reduce((sum, child) => sum + nodes(child), 0) : 1;
  const reply = { ok: true, v: 1, value };
  expect(nodes(reply)).toBeLessThanOrEqual(500_000);
  expect(Buffer.byteLength(canonical(reply))).toBeLessThanOrEqual(8_388_608);
  limited(() => apply([upsert("z", "", { facets: documents[0]!.facets.slice(0, 1) })], state), "facetEntries", 32_769, 32_768);
});

it("distinguishes query, document and wire constraints and rejects invalid controls", () => {
  for (const key of ["maxHighlights", "maxHighlightsPerDoc"] as const) {
    limited(() => query(empty, { text: "x", [key]: 16_385 }), key, 16_385, 16_384);
  }
  for (const options of [{ maxHighlights: -1 }, { maxHighlightsPerDoc: 1.5 }, { highlightOffset: 2 ** 32 }]) {
    expect(() => query(empty, { text: "x", ...options })).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
  }
  limited(() => query(empty, { text: "x ".repeat(17) }), "queryTerms", 17, 16);
  limited(() => query(empty, { text: "x", limit: 101 }), "queryLimit", 101, 100);
  limited(() => query(empty, { text: "x", facets: Array(17).fill("f") }), "facets", 17, 16);
  limited(() => apply([upsert("x", "a".repeat(8192))]), "documentBytes", 8193, 8192);
  limited(() => apply(Array(4097).fill(upsert("x", ""))), "edits", 4097, 4096);
  const edit: Edit = { op: "configure", config: { ...empty.search_config, stopWords: Array(128).fill("a") } };
  limited(() => apply(Array(4096).fill(edit)), "frameNodes", 500_001, 500_000);
  const tooLarge = { text: "x".repeat(8_388_608) };
  const frame = canonical({ op: "query", v: 1, state: empty, query: tooLarge });
  limited(() => query(empty, tooLarge), "frameBytes", Buffer.byteLength(frame), 8_388_608);
});

it("keeps historical highlight pages stable after a durable edit", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")))));
  const index = createDurableSearch({ wasm, store: {
    doc: "pages", actor: "tester", storage: new MemoryStorage(), brain, authorize: () => true, sampleContext: () => ctx,
  } });
  await index.create({ requestId: "create" });
  await index.apply({ baseTx: "0", requestId: "seed", edits: [upsert("a", "猫 猫 猫")] });
  const page = { text: "猫", highlightOffset: 1, maxHighlightsPerDoc: 1 };
  const result = await index.query({ query: page });
  expect(result).toMatchObject({ highlightsOmitted: 2, hits: [{ highlights: [{ byteStart: 4, charStart: 2 }] }] });
  await index.apply({ baseTx: "1", requestId: "edit", edits: [upsert("a", "")] });
  expect(await index.query({ query: page, at: "1" })).toEqual(result);
  expect((await index.query({ query: page })).total).toBe(0);
});
