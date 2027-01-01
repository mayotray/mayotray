import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSearch } from "@mayotray/search";
import type { Edit, Query } from "@mayotray/search";

const size = 1_000;
const batchSize = 50;
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const edits: Edit[] = Array.from({ length: size }, (_, i) => ({
  op: "upsert",
  document: {
    id: `part-${String(i).padStart(4, "0")}`,
    title: `${i % 2 ? "Bearing" : "Valve"} assembly ${i}`,
    body: `Révision 🔧 ${i % 10 === 0 ? "marine guide" : "industrial manual"} and replacement schedule`,
    tags: i % 4 ? "stock" : "stock recommended",
    facets: [
      { name: "available", value: { kind: "bool", value: i % 3 !== 0 } },
      { name: "grade", value: { kind: "i64", value: String(i - 500) } },
      { name: "class", value: { kind: "keyword", value: i % 2 ? "bearing" : "valve" } },
    ],
  },
}));
const queries: Query[] = [
  { text: "bearing replacement", facets: ["class", "available"], limit: 10, offset: 2 },
  { text: "mar", mode: "prefix", facets: ["class"], limit: 8 },
  { text: "valve", filter: {
    op: "and", filters: [
      { op: "range", name: "grade", min: "-20", max: "20" },
      { op: "eq", name: "available", value: { kind: "bool", value: true } },
    ],
  }, facets: ["grade"], limit: 7 },
  { text: " ... ", filter: {
    op: "not", filter: { op: "eq", name: "class", value: { kind: "keyword", value: "valve" } },
  }, facets: ["class"], limit: 3 },
  { text: "and", facets: ["class"] },
];

export async function replay(
  wasm: WebAssembly.Module,
  brainWasm: WebAssembly.Module,
  report: (stage: string, elapsedMs: number) => void = () => {},
): Promise<string> {
  const brain = createWasmBrainPort(brainWasm);
  const open = (storage: MemoryStorage) => createDurableSearch({
    wasm, store: { brain, storage, doc: "parts", actor: "fixture", authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs },
  });
  const storage = new MemoryStorage();
  const index = open(storage);
  await index.create({ requestId: "create" });
  let tx = 0;
  const start = performance.now();
  await index.apply({
    requestId: "settings", baseTx: String(tx++),
    edits: [{ op: "configure", config: { weights: { title: 3, body: 1, tags: 2 }, stopWords: ["and"] } }],
  });
  for (let i = 0; i < edits.length; i += batchSize) {
    await index.apply({
      requestId: `batch-${i}`, baseTx: String(tx++), edits: edits.slice(i, i + batchSize), diffLimit: 0,
    });
  }
  report("commit 1,000 docs", performance.now() - start);
  const queryStart = performance.now();
  const responses = [];
  for (const query of queries) responses.push(await index.query({ query }));
  report(`${queries.length} queries at head`, performance.now() - queryStart);
  if (responses[0]?.total !== size || responses[1]?.total !== 100 || responses[2]?.total !== 14 ||
      responses[3]?.total !== 500 || responses[4]?.total !== 0 ||
      !responses[0]?.hits.some(hit => hit.score > 0 && hit.highlights.length > 0)) {
    throw new Error("Search fixture did not exercise the expected matching and highlighting");
  }
  const coldStart = performance.now();
  const stored = storage.exportBytes();
  const cold = open(MemoryStorage.importBytes(stored));
  const reloaded = [];
  for (const query of queries) reloaded.push(await cold.query({ query }));
  if (canonical(reloaded) !== canonical(responses)) throw new Error("Cold queries differ from committed queries");
  const historical = await cold.query({ query: queries[0]!, at: "2" });
  const { state, revision } = await cold.snapshot();
  if (historical.total !== batchSize || state.search_documents.length !== size || revision.tx !== String(tx)) {
    throw new Error("Search fixture did not replay the expected historical and head snapshots");
  }
  report("cold replay, historical query and snapshot", performance.now() - coldStart);
  return canonical({ historical, responses, revision, stored: new TextDecoder().decode(stored) });
}
