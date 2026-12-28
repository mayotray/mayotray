import { MemoryStorage } from "@mayotray/host";
import type { Checkpoint, Proposal } from "@mayotray/host";
import { expect, it } from "vitest";
import { SqliteStorage } from "../src/index.js";
import { nodeSqlite } from "./node-sqlite.js";

const doc = "board";
const digest = "a".repeat(64);
const checkpoint = (tx: string): Checkpoint => ({ revision: { tx, digest, engine: "test/1" }, rows: [] });
const create: Proposal = {
  entry: { base: null, revision: checkpoint("0").revision, build: "test", tier: "test",
    operation: "{}", context: "{}", diff: null, patch: [] },
  receipt: { requestId: "create", fingerprint: digest, tx: "0", result: "{}" },
  checkpoint: checkpoint("0"),
};

it("refuses to compact a missing document or transaction with the same Conflict as MemoryStorage", async () => {
  const { db, backend } = nodeSqlite();
  const sqlite = new SqliteStorage(backend);
  for (const storage of [new MemoryStorage(), sqlite]) {
    await storage.commit(doc, create);
    for (const [id, tx] of [["missing", "1"], [doc, "1"], [doc, "0"]] as const) {
      await expect(storage.compact(id, "0", checkpoint(tx), digest)).rejects.toMatchObject({ name: "HostError", code: "Conflict" });
    }
    expect(await storage.floor(doc)).toBe("0");
    expect(await storage.load(doc)).toMatchObject({ at: create.entry.revision });
  }
  db.prepare("INSERT INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, 0, 2, x'7b')").run(doc, "1".padStart(20, "0"));
  await expect(sqlite.compact(doc, "0", checkpoint("1"), digest)).rejects.toMatchObject({ code: "CorruptHistory" });
  db.close();
});
