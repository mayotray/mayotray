import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runStorageAdapterSuite } from "@mayotray/host/testing";
import type { CommitFault, StorageAdapterFixture } from "@mayotray/host/testing";
import { canonical, createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Checkpoint, Entry, Proposal, Receipt, Revision, StorageAdapter } from "@mayotray/host";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function memoryFixture(bytes: Uint8Array, reopenedBytes = bytes): StorageAdapterFixture {
  let fault: CommitFault | undefined;
  let brainBytes = bytes;
  class FaultedMemory extends MemoryStorage {
    protected override beforePublish() {
      if (fault === "duringCommit") {
        fault = undefined;
        throw new Error("Interrupted with staged rows and journal, before publish");
      }
    }
  }
  let raw = new FaultedMemory();
  function adapter(store: FaultedMemory): StorageAdapter {
    return {
      head: doc => store.head(doc),
      receipt: (doc, requestId) => store.receipt(doc, requestId),
      load: (doc, at) => store.load(doc, at),
      range: (doc, after, through) => store.range(doc, after, through),
      async commit(doc, proposal) {
        if (fault === "beforeCommit") {
          fault = undefined;
          throw new Error("Interrupted before commit");
        }
        const result = await store.commit(doc, proposal);
        if (fault === "afterCommit") {
          fault = undefined;
          throw new Error("Lost reply after commit");
        }
        return result;
      },
    };
  }

  let storage = adapter(raw);
  function replace(snapshot: Uint8Array) {
    raw = new FaultedMemory();
    raw.importBytes(snapshot);
    storage = adapter(raw);
    return storage;
  }

  return {
    get storage() { return storage; },
    reopen() {
      brainBytes = reopenedBytes;
      return replace(raw.exportBytes());
    },
    createBrain: () => createWasmBrainPort(new WebAssembly.Module(new Uint8Array(brainBytes))),
    inject(mode) { fault = mode; },
    corrupt(doc, { kind, tx }) {
      const baseline = raw.exportBytes();
      const image = parseCanonical(decoder.decode(baseline)) as {
        v: 1; documents: { doc: string; head: Revision; checkpoints: Checkpoint[]; entries: Entry[] }[];
      };
      const document = image.documents.find(value => value.doc === doc)!;
      const entry = document.entries.find(value => value.revision.tx === tx);
      switch (kind) {
        case "checkpoint":
          document.checkpoints.find(value => value.revision.tx === tx)!.rows[0]!.body = "{}";
          break;
        case "beforeImage":
          entry!.patch[0]!.before = "{}";
          break;
        case "revisionDigest":
          entry!.revision.digest = "0".repeat(64);
          if (document.head.tx === tx) document.head.digest = entry!.revision.digest;
          break;
        case "gap":
          document.entries = document.entries.filter(value => value.revision.tx !== tx);
          break;
        case "engine":
          document.head.engine = "mayotray.sheet/2";
          break;
      }
      replace(encoder.encode(canonical(image)));
      return () => { replace(baseline); };
    },
  };
}

describe.each(["tier0_calc", "tier1_table", "brain"])("portable adapter suite with %s", tier => {
  it("passes commit, rollback, restart, history and fork conformance", async () => {
    const bytes = readFileSync(new URL(import.meta.resolve(tier === "brain" ?
      "@mayotray/brain/wasm/mayotray_brain.wasm" : `@mayotray/sheet/wasm/${tier}.wasm`)));
    await runStorageAdapterSuite(() => memoryFixture(bytes));
  }, 30_000);
});

it("reopens Tier 0 history with the actual Tier 1 module without migration writes", async () => {
  const read = (tier: string) => readFileSync(new URL(import.meta.resolve(`@mayotray/sheet/wasm/${tier}.wasm`)));
  const tier0 = read("tier0_calc");
  const tier1 = read("tier1_table");
  expect(tier0.equals(tier1)).toBe(false);
  await runStorageAdapterSuite(() => memoryFixture(tier0, tier1));
}, 30_000);

function proposal(base: Revision | null, requestId: string, before: string | null, after: string): Proposal {
  const revision = { tx: base ? String(BigInt(base.tx) + 1n) : "0", digest: "a".repeat(64), engine: "fixture" };
  const row = { relation: "cell", key: "[1]", body: after };
  const receipt: Receipt = { requestId, fingerprint: "b".repeat(64), tx: revision.tx, result: '{"ok":true}' };
  return {
    entry: {
      base, revision, build: "fixture", tier: "fixture", operation: "{}", context: "null", diff: null,
      patch: [{ relation: row.relation, key: row.key, before, after }],
    },
    receipt,
    ...(base ? {} : { checkpoint: { revision: { ...revision }, rows: [row] } }),
  };
}

it("clones every boundary and imports detached canonical bytes into an isolated store", async () => {
  const storage = new MemoryStorage();
  const input = proposal(null, "create", null, "[1]");
  const original = structuredClone(input);
  const decision = await storage.commit("test", input);
  expect(decision.kind).toBe("committed");
  if (decision.kind !== "committed") throw new Error("Expected a committed receipt");
  decision.receipt.result = "null";
  input.entry.revision.tx = "2";
  input.receipt.result = "null";
  input.checkpoint!.rows[0]!.body = "null";
  (await storage.head("test"))!.digest = "bad";
  (await storage.receipt("test", "create"))!.fingerprint = "bad";
  (await storage.load("test"))!.checkpoint.rows.length = 0;
  expect(await storage.head("test")).toEqual(original.entry.revision);
  expect(await storage.receipt("test", "create")).toEqual(original.receipt);
  expect((await storage.load("test"))?.checkpoint).toEqual(original.checkpoint);
  const detached = storage.exportBytes();
  const cold = MemoryStorage.importBytes(detached);
  expect(cold.exportBytes()).toEqual(detached);
  detached.fill(0);
  const next = proposal(original.entry.revision, "next", "[1]", "[2]");
  expect((await cold.commit("test", next)).kind).toBe("committed");
  (await cold.range("test", "0", "1"))[0]!.patch[0]!.after = "null";
  expect((await cold.range("test", "0", "1"))[0]).toEqual(next.entry);
  expect(await storage.head("test")).toEqual(original.entry.revision);
  expect(await storage.head("other")).toBeNull();
  expect(await cold.receipt("other", "create")).toBeNull();
});

it("checks receipt before CAS, requires full predecessor identity, and checks row before-images atomically", async () => {
  const storage = new MemoryStorage();
  const first = proposal(null, "create", null, "[1]");
  await storage.commit("test", first);
  const head = first.entry.revision;
  const next = proposal(head, "next", "[1]", "[2]");
  await storage.commit("test", next);
  expect(await storage.commit("test", first)).toEqual({ kind: "duplicate", receipt: first.receipt });
  expect(await storage.commit("test", { ...first, receipt: { ...first.receipt, fingerprint: "e".repeat(64) } }))
    .toEqual({ kind: "mismatch" });
  for (const bad of [{ digest: "d".repeat(64) }, { engine: "other" }]) {
    expect(await storage.commit("test", proposal({ ...next.entry.revision, ...bad }, "bad", "[2]", "[3]")))
      .toEqual({ kind: "conflict", head: next.entry.revision });
  }
  const before = storage.exportBytes();
  await expect(storage.commit("test", proposal(next.entry.revision, "bad", "[0]", "[3]")))
    .rejects.toMatchObject({ code: "CorruptHistory" });
  expect(storage.exportBytes()).toEqual(before);
  expect(await storage.receipt("test", "bad")).toBeNull();
});
