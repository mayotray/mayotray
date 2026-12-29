import { expect, it } from "vitest";
import { canonical } from "../src/canonical.js";
import { receiptPruneCutoff } from "../src/compaction.js";
import { createCommit } from "../src/evidence.js";
import { MemoryStorage } from "../src/memory.js";
import type { Entry } from "../src/types.js";

const doc = "board";
const digest = "a".repeat(64);
const revision = (tx: number) => ({ tx: String(tx), digest, engine: "test/1" });

it("requires explicit pruning intent without reading inherited or computed cutoffs", () => {
  let reads = 0;
  expect(receiptPruneCutoff("5", {})).toBeUndefined();
  for (const options of [
    Object.create({ pruneReceiptsBeforeTx: "2" }),
    { get pruneReceiptsBeforeTx() { reads++; return "2"; } },
    { pruneReceiptsBeforeTx: "2", extra: true },
  ]) expect(() => receiptPruneCutoff("5", options)).toThrow("InvalidRequest");
  expect(reads).toBe(0);
});

it("bounds receipt cleanup across restarts and rejects conflicting spent IDs on import", async () => {
  const storage = new MemoryStorage();
  for (let tx = 0; tx <= 1002; tx++) {
    const entry: Entry = {
      revision: revision(tx), base: tx ? revision(tx - 1) : null,
      operation: "{}", context: "{}", diff: tx ? "{}" : null, patch: [], build: "test", tier: "test",
    };
    entry.commit = await createCommit(doc, entry, storage.headCommitDigest(doc), digest, { actor: "test", cause: "decision" });
    const receipt = { requestId: `set-${tx}`, tx: String(tx), fingerprint: digest, result: "{}" };
    await storage.commit(doc, { entry, receipt, ...(tx === 0 && { checkpoint: { revision: entry.revision, rows: [] } }) });
  }
  const cold = MemoryStorage.importBytes(storage.exportBytes());
  const checkpoint = { revision: revision(1001), rows: [] };
  const cutoff = { pruneReceiptsBeforeTx: "1001" };
  const pin = (await cold.range(doc, "1000", "1001"))[0]!.commit!.commitDigest;
  await expect(cold.compact(doc, "0", checkpoint, digest, cutoff)).rejects.toMatchObject({ code: "Conflict" });
  expect(await cold.receipt(doc, "set-0")).not.toBeNull();
  await cold.compact(doc, "0", checkpoint, pin, cutoff);
  expect(await cold.receipt(doc, "set-999")).toBeNull();
  expect(await cold.receipt(doc, "set-1000")).not.toBeNull();
  const data = JSON.parse(new TextDecoder().decode(cold.exportBytes()));
  expect(data.documents[0].receipts).toHaveLength(3);
  for (const ids of [null, ["set-1", "set-1"], ["set-1000"], ["invalid id"]]) {
    data.documents[0].prunedRequestIds = ids;
    expect(() => MemoryStorage.importBytes(new TextEncoder().encode(canonical(data)))).toThrow("CorruptHistory");
  }
  await cold.compact(doc, "1001", { revision: revision(1002), rows: [] }, cold.headCommitDigest(doc)!, cutoff);
  expect(await cold.receipt(doc, "set-1000")).toBeNull();
  expect(await cold.receipt(doc, "set-1001")).not.toBeNull();
});
