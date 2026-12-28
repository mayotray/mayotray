import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { loadEngine, parseCanonical, run } from "@mayotray/host";
import { expect, it } from "vitest";

const bytes = loadBrainWasm();
const wasm = new WebAssembly.Module(bytes);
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
