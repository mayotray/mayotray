import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage, restoreSlice } from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurablePolicy } from "@mayotray/policy";
import type { Snapshot } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { expect, it } from "vitest";
import { approval, ctx, initial, quote, runQuote } from "./quote.js";

const bytes = loadPolicyWasm();
const wasm = compileBuild(bytes);
const sheet = loadSheetWasm("tier0_calc");
const brain = createBrain({ wasm: loadBrainWasm() });

it("propagates a quote decision through Link, settles the Cut and blocks a broken Sheet margin", async () => {
  const result = await runQuote({ policy: bytes, sheet, link: loadLinkWasm() });
  expect(result).toContain('"reason":"ErroredInput"');
}, 30_000);

it("restores sparse policy history, forwards strict replay options and enforces the archive floor", async () => {
  const records = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    async put(key: string, record: SealedSlice<Snapshot>) { records.set(key, record); },
    async get(key: string) { return records.get(key) ?? null; },
  };
  let storage = new MemoryStorage();
  const options = (doc: string) => ({
    doc, actor: "reviewer", brain, storage, requireBuild: true, archive, authorize: () => true, sampleContext: () => ctx,
  });
  const open = (doc = "quotes") => createDurablePolicy({ wasm, store: options(doc) });
  const opaque = createDurablePolicy({ wasm: new WebAssembly.Module(bytes), store: options("quotes") });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const policy = open();
  await policy.create({ requestId: "create" });
  const start = await policy.pin();
  await policy.apply({ requestId: "baseline", baseTx: "0", edits: initial });
  const baseline = await policy.snapshot();
  const preview = await policy.preview({ at: "1", ctx, edits: [approval] });
  expect(preview.flips).toEqual([]);
  expect(await policy.snapshot()).toEqual(baseline);
  await policy.apply({ requestId: "threshold", baseTx: "1", edits: [approval] });
  const [entry] = await storage.range("quotes", "1", "2");
  expect(entry?.patch.map(row => row.relation)).toEqual(["meta", "rule"]);
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open();
  expect(await cold.snapshot({ at: "1" })).toEqual(baseline);
  expect(await cold.inspect()).toMatchObject({ tx: "2", requireApproval: 1 });
  expect(await cold.audit()).toEqual(preview.audit);
  expect((await cold.trace({ at: "1", request: quote })).decision).toBe("allow");
  expect((await cold.trace({ request: quote })).decision).toBe("require_approval");
  await cold.fork({ requestId: "fork", target: "copy", at: "1" });
  expect((await open("copy").snapshot()).state).toEqual({ ...baseline.state, tx: "0" });
  await cold.revertTo({ requestId: "undo", baseTx: "2", tx: "1" });
  expect((await cold.snapshot()).state).toEqual({ ...baseline.state, tx: "3" });
  const end = await cold.pin();
  const slice = await cold.slice(start.tx, end.tx, end);
  const bounds = { start, end };
  expect(await restoreSlice(slice, bounds, cold.kit)).toEqual({ grade: "restore", ...await cold.snapshot() });
  const resolved: string[] = [];
  const detached = createDurablePolicy({
    wasm, store: {
      ...options("quotes"), storage: new MemoryStorage(), authorize: () => false,
      resolveKit(digest) { resolved.push(digest); return cold.kit; },
    },
  });
  expect(await detached.reexecute(slice, bounds)).toEqual({ grade: "re-execute", ...await cold.snapshot() });
  expect(new Set(resolved)).toEqual(new Set([end.buildDigest]));
  await expect(cold.compact("2")).rejects.toMatchObject({ code: "NotSealed" });
  const seal = await cold.seal("2");
  expect(records.get(seal.key)?.builds[end.buildDigest]).toEqual(new Uint8Array(bytes));
  await cold.compact("2");
  await expect(cold.snapshot({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
  expect(await detached.reexecute(slice, bounds)).toEqual({ grade: "re-execute", ...await cold.snapshot() });
});
