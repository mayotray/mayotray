import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createWasmBrainPort, type PlanRequest, type Revision } from "@mayotray/host";

const engine = "mayotray.sheet/1";
const revision = (tx: string, digit = "a"): Revision => ({ tx, engine, digest: digit.repeat(64) });
const fingerprint = "f".repeat(64);
const genesis: PlanRequest = {
  method: "create", head: null, baseTx: null, at: null, sourceHead: null, fingerprint, prior: null,
};

describe.each(["tier0_calc", "tier1_table", "brain"])("%s brain protocol", tier => {
  const file = new URL(import.meta.resolve(tier === "brain" ?
    "@mayotray/brain/wasm/mayotray_brain.wasm" : `@mayotray/sheet/wasm/${tier}.wasm`));
  const module = new WebAssembly.Module(readFileSync(file));
  const brain = createWasmBrainPort(module);

  it("plans genesis and checkpoint boundaries without incrementing stale or exhausted heads", () => {
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    expect(brain.plan(genesis)).toEqual({ action: "stage", at: null, baseTx: null, checkpoint: true, tx: "0" });
    expect(brain.plan({ ...genesis, method: "fork", at: "8", sourceHead: "9" }))
      .toEqual({ action: "stage", at: "8", baseTx: null, checkpoint: true, tx: "0" });
    for (const [baseTx, tx, checkpoint] of [
      ["62", "63", false], ["63", "64", true], ["64", "65", false],
      ["9007199254740993", "9007199254740994", false],
      ["18446744073709551614", "18446744073709551615", false],
    ] as const) {
      expect(brain.plan({ ...genesis, method: "apply", head: revision(baseTx), baseTx }))
        .toEqual({ action: "stage", at: null, baseTx, checkpoint, tx });
    }
    const max = "18446744073709551615";
    expect(() => brain.plan({ ...genesis, method: "apply", head: revision(max), baseTx: max }))
      .toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
    expect(() => brain.plan({ ...genesis, method: "apply", head: revision("3"), baseTx: "1" }))
      .toThrowError(expect.objectContaining({ code: "Conflict", details: { headTx: "3" } }));
  });

  it("puts receipt evidence ahead of stale base and refuses incompatible method facts", () => {
    const stale: PlanRequest = { ...genesis, method: "apply", head: revision("18"), baseTx: "1" };
    expect(brain.plan({ ...stale, prior: { fingerprint, tx: "2" } })).toEqual({ action: "reuse", tx: "2" });
    expect(() => brain.plan({ ...stale, prior: { fingerprint: "a".repeat(64), tx: "2" } }))
      .toThrowError(expect.objectContaining({ code: "RequestMismatch" }));
    expect(() => brain.plan({ ...stale, head: null }))
      .toThrowError(expect.objectContaining({ code: "Conflict", details: { headTx: null } }));
    for (const bad of [
      { ...genesis, method: "fork", at: "1", sourceHead: "0" },
      { ...genesis, method: "revertTo", head: revision("0"), baseTx: "0", at: "1" },
      { ...genesis, method: "revertTo", head: revision("0"), baseTx: "0" },
      { ...stale, at: "1" },
      { ...stale, fingerprint: "F".repeat(64) },
      { ...stale, head: revision("01") },
      { ...stale, head: revision("1", "g") },
      { ...stale, prior: { fingerprint, tx: "00" } },
      { ...stale, extra: null },
    ] as const) {
      expect(() => brain.plan(bad)).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
    }
  });

  it("uses exact links and checks u64 windows across the JS integer boundary", () => {
    const start = revision("9007199254740993");
    const end = revision("9007199254740994", "b");
    const links = [{ base: start, revision: end }];
    expect(brain.verify({ start, links, end })).toEqual({ tx: end.tx });
    expect(brain.verify({ start, links: [], end: start })).toEqual({ tx: start.tx });
    for (const bad of [
      { start, links, end: revision(end.tx, "c") },
      { start, links: [], end },
      { start, links, end: start },
      { start: revision(start.tx, "c"), links, end },
      { start, links: [{ base: start, revision: start }], end: start },
    ]) expect(() => brain.verify(bad)).toThrowError(expect.objectContaining({ code: "CorruptHistory" }));
    expect(() => brain.verify({ start, links, end: { ...end, engine: "mayotray.sheet/2" } }))
      .toThrowError(expect.objectContaining({ code: "EngineMismatch" }));
    expect(brain.window({ after: start.tx, through: "9007199254741993" }))
      .toEqual({ after: start.tx, through: "9007199254741993", count: 1000 });
    expect(() => brain.window({ after: start.tx, through: "9007199254741994" }))
      .toThrowError(expect.objectContaining({ code: "ChangesUnavailable", details: { reason: "gap" } }));
    expect(() => brain.window({ after: end.tx, through: start.tx }))
      .toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
  });

  it("checks inclusive read bounds and retained evidence above the JS integer boundary", () => {
    const base = revision("9007199254740992");
    const anchor = revision("9007199254740993");
    const end = revision("9007199254740994", "b");
    const request = { floor: anchor.tx, at: anchor.tx, head: end.tx };
    expect(brain.checkRead(request)).toEqual({ tx: anchor.tx });
    expect(() => brain.checkRead({ ...request, at: base.tx }))
      .toThrowError(expect.objectContaining({ code: "BelowFloor", details: { floor: anchor.tx } }));
    expect(() => brain.checkRead({ ...request, head: base.tx })).toThrow("CorruptHistory");
    for (const at of ["01", "9007199254740995", "18446744073709551616"]) {
      expect(() => brain.checkRead({ ...request, at })).toThrow("InvalidRequest");
    }
    const entries = [{ base, revision: anchor }, { base: anchor, revision: end, actor: "lee", receiptId: "edit" }];
    expect(brain.verifyRetained({ anchor, entries, end })).toEqual({ tx: end.tx });
    expect(() => brain.verifyRetained({ anchor, entries: [], end })).toThrow("CorruptHistory");
    expect(() => brain.verifyRetained({ anchor, entries: [{ base: null, revision: anchor }], end: anchor }))
      .toThrow("CorruptHistory");
    expect(() => brain.verifyRetained({ anchor: revision(anchor.tx, "c"), entries, end })).toThrow("CorruptHistory");
    expect(() => brain.verifyRetained({ anchor, entries, end: { ...end, engine: "mayotray.sheet/2" } }))
      .toThrow("EngineMismatch");
    const malformed = { base, revision: anchor, extra: true };
    expect(() => brain.verifyRetained({ anchor, entries: [malformed], end: anchor }))
      .toThrow("InvalidRequest");
  });
});

it("bounds retained evidence at one inclusive anchor plus 4096 links", () => {
  const wasm = readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));
  const brain = createWasmBrainPort(new WebAssembly.Module(wasm));
  const anchor = revision("0");
  const entries = Array.from({ length: 4098 }, (_, i) => ({
    base: i ? revision(String(i - 1)) : null, revision: revision(String(i)),
  }));
  expect(brain.verifyRetained({ anchor, entries: entries.slice(0, -1), end: revision("4096") })).toEqual({ tx: "4096" });
  expect(() => brain.verifyRetained({ anchor, entries, end: revision("4097") })).toThrow("LimitExceeded");
});
