import { expect, it } from "vitest";
import { createCommit, legacyCommitDigest } from "../src/evidence.js";
import { MemoryStorage } from "../src/memory.js";
import type { Proposal, Revision } from "../src/types.js";

it("returns the stored receipt to concurrent identical requests on a headerless head", async () => {
  const doc = "board";
  const digest = "a".repeat(64);
  const revision = (tx: string): Revision => ({ tx, digest, engine: "test/1" });
  const proposal = (tx: string, base: Revision | null): Proposal => ({
    entry: { revision: revision(tx), base, build: "test", tier: "test", operation: "{}", context: "{}", diff: null, patch: [] },
    receipt: { tx, requestId: `write-${tx}`, fingerprint: digest, result: "{}" },
  });
  const storage = new MemoryStorage();
  const initial = proposal("0", null);
  initial.checkpoint = { revision: initial.entry.revision, rows: [] };
  await storage.commit(doc, initial);
  expect(storage.headCommitDigest(doc)).toBeNull();

  const write = proposal("1", initial.entry.revision);
  const parent = await legacyCommitDigest(doc, initial.entry.revision);
  write.entry.commit = await createCommit(doc, write.entry, parent, digest, { actor: "test", cause: "decision" });
  const results = await Promise.all([storage.commit(doc, write), storage.commit(doc, write)]);
  expect(results.map(({ kind }) => kind).sort()).toEqual(["committed", "duplicate"]);
  for (const result of results) expect(result).toMatchObject({ receipt: write.receipt });
  expect(await storage.head(doc)).toEqual(write.entry.revision);
});
