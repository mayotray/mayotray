import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSql } from "@mayotray/sql";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const int = (value: string) => ({ kind: "i64Decimal", value } as const);

export async function replay(wasm: WebAssembly.Module, brainWasm: WebAssembly.Module): Promise<string> {
  const brain = createWasmBrainPort(brainWasm);
  const open = (storage: MemoryStorage) => createDurableSql({
    wasm, store: { doc: "sales", actor: "reader", brain, storage, authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs },
  });
  const storage = new MemoryStorage();
  const db = open(storage);
  await db.create({ requestId: "init" });
  const aggregate = "SELECT SUM(amount) AS total FROM orders";
  await db.apply({
    requestId: "seed", baseTx: "0", edits: [
      { op: "putTable", table: {
        name: "orders", columns: [{ name: "amount", type: "i64" }],
        rows: [{ id: "a", values: [int("9007199254740993")] }, { id: "b", values: [int("7")] }],
      } },
      { op: "saveView", name: "summary", sql: aggregate },
    ],
  });
  await db.apply({
    requestId: "update", baseTx: "1",
    edits: [{ op: "upsert", table: "orders", row: { id: "b", values: [int("9")] } }],
  });
  const sql = "SELECT total FROM summary";
  const stored = storage.exportBytes();
  const cold = open(MemoryStorage.importBytes(stored));
  const previous = await cold.query({ sql, at: "1" });
  const current = await cold.query({ sql });
  const plan = await cold.explain({ sql: aggregate });
  if (canonical(previous.rows) !== canonical([[int("9007199254741000")]]) ||
      canonical(current.rows) !== canonical([[int("9007199254741002")]]) ||
      canonical(current) !== canonical(await db.query({ sql })) || canonical(plan.dependencies) !== '["orders"]') {
    throw new Error("Cold SQL replay did not reproduce the expected view or plan");
  }
  const { revision } = await cold.snapshot();
  return canonical({ previous, current, plan, revision, stored: new TextDecoder().decode(stored) });
}
