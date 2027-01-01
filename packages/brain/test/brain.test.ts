import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, createDurableHost, loadEngine, MemoryStorage, parseCanonical, run, type BaseDiff, type Kit } from "@mayotray/host";
import { expect, it } from "vitest";

const bytes = loadBrainWasm();
const wasm = new WebAssembly.Module(bytes);

it("checks recorded time independently of transaction ordering on both verification paths", () => {
  const brain = createBrain({ wasm });
  const base = { tx: "0", digest: "a".repeat(64), engine: "test", recordedAtMs: "10" };
  const next = { ...base, tx: "1" };
  const verify = (revision: typeof next) => brain.verify({ start: base, links: [{ base, revision }], end: revision });
  expect(verify(next)).toEqual({ tx: "1" });
  expect(() => verify({ ...next, recordedAtMs: "9" })).toThrow("CorruptHistory");
  expect(() => verify({ ...next, recordedAtMs: "010" })).toThrow("InvalidRequest");
  const end = { ...next, recordedAtMs: "9" };
  expect(() => brain.verifyRetained({ anchor: end, entries: [{ base, revision: end }], end })).toThrow("CorruptHistory");
});

it("keeps modeled time, commit time, retries, forks and reverts independent", async () => {
  type State = { tx: string; clock: string };
  const kit: Kit<State, never, BaseDiff> = {
    init: ({ ctx }) => ({ state: { tx: "0", clock: ctx.clockMs } }),
    validate: ({ state }) => state,
    apply({ baseTx, ctx }) {
      const tx = String(BigInt(baseTx) + 1n);
      return { state: { tx, clock: ctx.clockMs }, diff: { v: 1, baseTx, tx } };
    },
    transition({ baseTx, target }) {
      const tx = String(BigInt(baseTx) + 1n);
      return { state: { ...target, tx }, diff: { v: 1, baseTx, tx } };
    },
    fork: ({ state }) => ({ state: { ...state, tx: "0" } }),
    toRows: state => [{ relation: "state", key: "0", body: canonical(state) }],
    fromRows: rows => JSON.parse(rows[0]!.body),
  };
  const samples = ["0", "0", "100", "98", "103", "110"];
  const storage = new MemoryStorage();
  const open = (doc: string) => createDurableHost({
    doc, kit, storage, brain: createBrain({ wasm }), actor: "alex", engine: "example/1",
    tier: "test", build: "example", authorize: () => true,
    sampleContext: () => ({ clockMs: "900", seed: "0", timeZone: "UTC", tzVersion: "2026e" }),
    sampleRecordedAtMs: () => samples.shift()!,
  });
  const host = open("source");
  const created = await host.create({ requestId: "create" });
  expect(await host.create({ requestId: "create" })).toBe(created);
  for (const baseTx of ["0", "1", "2"]) {
    await host.apply({ requestId: "change-" + baseTx, baseTx, edits: [],
      ctx: { clockMs: String(800 - Number(baseTx)), seed: "0", timeZone: "UTC", tzVersion: "2026e" } });
  }
  expect((await host.readAtTime("0"))?.revision.tx).toBe("1");
  expect(await host.recording()).toMatchObject({ recordedAtMs: "100", observedAtMs: "98" });
  await host.revertTo({ requestId: "revert", baseTx: "3", tx: "0" });
  await host.fork({ requestId: "fork", at: "2", target: "branch" });
  expect(samples).toEqual([]);
  expect(await open("source").readAtTime("100")).toMatchObject({ state: { tx: "3", clock: "798" } });
  expect(await host.readAtTime("103")).toMatchObject({ state: { tx: "4", clock: "900" } });
  expect(await open("branch").readAtTime("109")).toBeNull();
  expect(await open("branch").readAtTime("110")).toMatchObject({ state: { tx: "0", clock: "799" } });
  await expect(host.readAtTime("01")).rejects.toThrow("InvalidRequest");
});
const invoke = (frame: string) => parseCanonical(new TextDecoder().decode(
  run(wasm, new TextEncoder().encode(frame), { initialOutputCapacity: 1 }),
));

it("discovers a standalone primitive and accepts both bytes and compiled modules", () => {
  expect(loadEngine(wasm).info).toEqual({
    kit: "mayotray.brain", abi: 1, schema: 1, hooks: [],
    capabilities: ["brain.checkRead", "brain.plan", "brain.verify", "brain.verifyRetained", "brain.window"],
  });
  for (const source of [bytes, wasm]) {
    const brain = createBrain({ wasm: source });
    expect(brain.checkRead({ floor: "1", at: "1", head: "2" })).toEqual({ tx: "1" });
    expect(() => brain.window({ after: "0", through: "1001" }))
      .toThrowError(expect.objectContaining({ code: "ChangesUnavailable", details: { reason: "gap" } }));
  }
});

it("counts the whole frame across small arrays before decoding the operation", () => {
  const rows = Array(499).fill(`[${"0,".repeat(999)}0]`);
  const frame = (tail: number) => `{"op":"info","v":1,"extra":[${rows.join(",")},[${"0,".repeat(tail - 1)}0]]}`;
  expect(invoke(frame(496))).toMatchObject({ ok: false, code: "InvalidRequest" });
  expect(invoke(frame(497))).toMatchObject({ ok: false, code: "LimitExceeded" });
  expect(invoke('{"op":"info","v":1}')).toMatchObject({ ok: true });
});

it("rejects escaped duplicate keys and noncanonical or unsupported wire fields", () => {
  for (const frame of [
    '{"op":"info","v":1,"\\u0076":1}', '{"op":"brain.window","after":"0","through":"01","v":1}',
    '{"op":"brain.checkRead","floor":"0","head":"1","at":1,"v":1}', '{"op":"apply","v":1}',
  ]) expect(invoke(frame)).toEqual({ ok: false, code: "InvalidRequest", details: {}, v: 1 });
  expect(invoke('{"op":"info","v":2}')).toMatchObject({ ok: false, code: "UnsupportedVersion" });
});

it("accepts the maximum retained chain but not an extra link", () => {
  const brain = createBrain({ wasm });
  const revision = (tx: number) => ({ engine: "mayotray.table/1", tx: String(tx), digest: "d".repeat(64) });
  const links = Array.from({ length: 4097 }, (_, i) => ({ base: revision(i), revision: revision(i + 1) }));
  const entries = [{ base: null, revision: revision(0) }, ...links.slice(0, -1)];
  const request = { anchor: revision(0), entries, end: revision(4096) };
  expect(brain.verifyRetained(request)).toEqual({ tx: "4096" });
  expect(() => brain.verifyRetained({ ...request, entries: [...entries, links[4096]!], end: revision(4097) }))
    .toThrow("LimitExceeded");
  expect(() => brain.verify({ start: request.anchor, links, end: revision(4097) })).toThrow("LimitExceeded");
});
