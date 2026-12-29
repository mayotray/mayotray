import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, compileBuild, MemoryStorage, restoreSlice } from "@mayotray/host";
import { createWorkbook } from "@mayotray/sheet";
import { SqliteStorage } from "@mayotray/cloudflare";
import { nodeSqlite } from "../test/node-sqlite.ts";

assert.ok(["keep", "prune"].includes(process.argv[2]), "Expected keep or prune");
const prune = process.argv[2] === "prune";
const doc = "board";
const module = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
const sampleContext = () => ({ clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" });
const write = tx => ({ requestId: `write-${tx}`, baseTx: String(tx - 1),
  edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: String(tx) }] });
const temp = mkdtempSync(join(tmpdir(), "mayotray-compaction-"));

function open(path, incrementalVacuum) {
  const { db, backend } = nodeSqlite(path);
  db.exec(`PRAGMA auto_vacuum=${incrementalVacuum ? "INCREMENTAL" : "NONE"}`);
  return { db, storage: new SqliteStorage(backend, { incrementalVacuum: prune && incrementalVacuum }) };
}

function measure(store, path) {
  if (store.db) {
    const get = query => store.db.prepare(query).get();
    return { bytes: statSync(path).size, ...get("PRAGMA page_size"), ...get("PRAGMA freelist_count"),
      ...get("SELECT count(DISTINCT request_id) AS count, sum(length(body)) AS payload FROM receipts") };
  }
  const bytes = store.storage.exportBytes();
  const { receipts } = JSON.parse(new TextDecoder().decode(bytes)).documents[0];
  return { bytes: bytes.length, count: receipts.length, payload: Buffer.byteLength(canonical(receipts)) };
}

try {
  for (const mode of ["memory", "none", "incremental"]) {
    const memory = mode === "memory";
    const path = join(temp, `${mode}.db`);
    const reopen = () => open(path, mode === "incremental");
    let store = memory ? { storage: new MemoryStorage() } : reopen();
    const size = memory ? 2000 : 1000;
    const floor = String(size / 2);
    const sealed = new Map();
    const archive = { put: async (key, value) => { sealed.set(key, value); }, get: async key => sealed.get(key) ?? null };
    const book = () => createWorkbook({ doc, storage: store.storage, module, sampleContext, requireBuild: true, archive });
    const host = book();
    await host.create({ requestId: "init" });
    let receipt;
    for (let tx = 1; tx <= size; tx++) {
      const response = await host.apply(write(tx));
      if (tx === size / 2) receipt = response;
    }
    const end = await host.pin();
    const snapshot = await host.snapshot();
    const before = measure(store, path);
    const sealStart = performance.now();
    const record = await host.seal(floor);
    const sealMs = performance.now() - sealStart;
    const compactStart = performance.now();
    const pin = await host.compact(floor, archive, prune ? { pruneReceiptsBeforeTx: floor } : undefined);
    const compactMs = performance.now() - compactStart;
    assert.deepEqual(pin, record.end);
    const after = measure(store, path);
    store.db?.close();
    store = memory ? { storage: MemoryStorage.importBytes(store.storage.exportBytes()) } : reopen();
    const cold = book();
    assert.deepEqual(await cold.pin(), end);
    assert.deepEqual(await cold.snapshot(), snapshot);
    const tail = await cold.slice(floor, end.tx, end);
    const bounds = { start: pin, end };
    assert.deepEqual((await restoreSlice(tail, bounds, cold.kit)).state, snapshot.state);
    assert.deepEqual((await cold.reexecute(tail, bounds)).state, snapshot.state);
    const prefix = sealed.get(record.key).slice;
    assert.deepEqual((await cold.reexecute(prefix, record)).state, (await cold.snapshot({ at: floor })).state);
    assert.equal(await cold.apply(write(size / 2)), receipt);
    assert.equal(!!(await store.storage.receipt(doc, "write-1")), !prune);
    assert.equal(after.count, size + 1 - (prune ? size / 2 : 0));
    console.log(JSON.stringify({ mode, prune, size, floor, before, after, sealMs, compactMs, pin: end.commitDigest }));
    store.db?.close();
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
