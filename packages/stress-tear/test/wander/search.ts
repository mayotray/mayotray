import { canonical } from "@mayotray/host";
import { createSearch, type Document, type Edit, type MutationDiff, type Query, type QueryResult, type SearchConfig, type Snapshot } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { type Scenario, type Move, same, ctx } from "./oracle.js";

const words = ["alpha", "alpine", "beta", "café", "gamma", "the"] as const;
const word = (index: number) => words[index % words.length]!;
const status = (index: number) => ({ kind: "keyword", value: index % 2 ? "closed" : "open" } as const);
const hotQuery: Query = { text: "alpha", facets: ["status", "rank", "active"] };

function document(id: string, a: number, b: number, c: number): Document {
  return {
    id,
    title: `😀 ${word(b)} ${word(c)}`,
    body: `${word(c)}, ${word(b)} ${word(b + c)}`,
    tags: word(a + c),
    facets: [
      { name: "status", value: status(b) },
      { name: "rank", value: { kind: "i64", value: String(c % 11 - 5) } },
      { name: "active", value: { kind: "bool", value: c % 2 === 0 } },
    ],
  };
}

function probe(a: number, b: number, c: number): Query {
  const page = { facets: hotQuery.facets!, limit: b % 8, offset: c % 4 };
  switch (a % 4) {
    case 0: return { ...page, text: `${word(b)} ${word(c)}` };
    case 1: return {
      ...page, text: word(c).slice(0, 2), mode: "prefix",
      filter: { op: "eq", name: "status", value: status(b) },
    };
    case 2: return {
      ...page, text: "",
      filter: { op: "range", name: "rank", min: String(b % 6 - 5), max: String(c % 6) },
    };
    default: return { ...page, text: word(c).toUpperCase() };
  }
}

function difference(before: Snapshot, after: Snapshot): MutationDiff {
  const oldDocs = new Map(before.search_documents.map(doc => [doc.id, doc]));
  const newDocs = new Map(after.search_documents.map(doc => [doc.id, doc]));
  const keys = [...new Set([...oldDocs.keys(), ...newDocs.keys()])].sort()
    .filter(id => canonical(oldDocs.get(id) ?? null) !== canonical(newDocs.get(id) ?? null))
    .map(id => `document/${id}` as const);
  const changed: (`document/${string}` | "config")[] = keys;
  if (canonical(before.search_config) !== canonical(after.search_config)) changed.unshift("config");
  return {
    v: 1, baseTx: before.tx, tx: after.tx, recomputedDependents: [],
    changedInputs: changed.map(key => ({ element: { named: { namespace: "mayotray.search", key } } })),
  };
}

export const search: Scenario = {
  start(plant) {
    const compiled = new WebAssembly.Module(loadSearchWasm());
    const live = createSearch({ wasm: compiled });
    let state = live.init({ ctx }).state;
    let priorCold: Snapshot | undefined;
    let cachedHot: QueryResult | undefined;
    let config: SearchConfig | undefined;
    const documents = new Map<string, Document>();

    return ([op, a, b, c]: Move) => {
      const cold = createSearch({ wasm: structuredClone(compiled) });
      const empty = cold.init({ ctx }).state;
      const before = priorCold ?? empty;
      const id = `d${a % 8}`;
      const old = documents.get(id);
      let edit: Edit | undefined;
      switch (op % 8) {
        case 0:
        case 1:
        case 2:
        case 3: {
          const next = op % 8 === 3 && old ? {
            ...old, body: `${word(b)} ${word(c)} ${word(b)}`, facets: document(id, a, b, c).facets,
          } : document(id, a, b, c);
          if (!old) cachedHot = undefined;
          documents.set(id, next);
          edit = { op: "upsert", document: next };
          break;
        }
        case 4:
          documents.delete(id);
          edit = { op: "delete", id };
          break;
        case 5:
          config = {
            weights: { title: 1 + a % 5, body: 1 + b % 4, tags: 1 + c % 3 },
            stopWords: c % 2 ? ["THE", word(b).toUpperCase()] : [],
          };
          cachedHot = undefined;
          edit = { op: "configure", config };
          break;
      }
      const rebuild: Edit[] = [...documents.values()].map(document => ({ op: "upsert", document }));
      if (config) rebuild.push({ op: "configure", config });
      const rebuilt = rebuild.length ? cold.apply({ state: empty, baseTx: empty.tx, ctx, edits: rebuild }).state : empty;
      const expected = { ...rebuilt, tx: edit ? String(BigInt(before.tx) + 1n) : before.tx };

      if (edit) {
        const result = live.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
        state = result.state;
        same("search.diff", result.diff, difference(before, expected));
      }
      same("search.snapshot", state, expected);
      priorCold = expected;

      const liveHot = cachedHot ? { ...cachedHot, tx: state.tx } : live.query({ state, query: hotQuery });
      if (plant) cachedHot = liveHot;
      same("search.hotQuery", liveHot, cold.query({ state: expected, query: hotQuery }));
      const query = probe(a, b, c);
      same("search.query", live.query({ state, query }), cold.query({ state: expected, query }));
    };
  },
};
