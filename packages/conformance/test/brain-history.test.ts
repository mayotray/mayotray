import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, run } from "@mayotray/host";
import { loadSheetWasm } from "@mayotray/sheet/node";

it.each(["brain", "tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const)(
  "accepts only omitted or canonical string recording times on %s", name => {
    const guest = new WebAssembly.Module(name === "brain" ? loadBrainWasm() : loadSheetWasm(name));
    const revision = { tx: "0", digest: "a".repeat(64), engine: "mayotray.sheet/1" };
    function call(input: object) {
      const bytes = new TextEncoder().encode(canonical({ v: 1, ...input }));
      return JSON.parse(new TextDecoder().decode(run(guest, bytes)));
    }
    for (const evidence of [{}, { recordedAtMs: "0" }, { recordedAtMs: "18446744073709551615" }]) {
      const start = { ...revision, ...evidence };
      expect(call({ op: "brain.verify", start, links: [], end: start })).toMatchObject({ ok: true });
    }
    for (const recordedAtMs of [null, 0, "", "01", "-1", "18446744073709551616"]) {
      const start = { ...revision, recordedAtMs };
      const invalid = { ok: false, code: "InvalidRequest" };
      expect(call({ op: "brain.plan", method: "apply", head: start, baseTx: "0", at: null,
        sourceHead: null, fingerprint: revision.digest, prior: null })).toMatchObject(invalid);
      expect(call({ op: "brain.verify", start, links: [], end: start })).toMatchObject(invalid);
      expect(call({ op: "brain.verifyRetained", anchor: start, entries: [{ base: null, revision: start }],
        end: start })).toMatchObject(invalid);
    }
  },
);

it("returns a structured verification limit through the packaged Brain port", () => {
  const wasm = new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"));
  const guest = new WebAssembly.Module(readFileSync(wasm));
  const rev = (tx: number) => ({ tx: String(tx), digest: "a".repeat(64), engine: "mayotray.sheet/1" });
  const verify = (count: number) => {
    const links = Array.from({ length: count }, (_, i) => ({ base: rev(i), revision: rev(i + 1) }));
    const request = canonical({ op: "brain.verify", v: 1, start: rev(0), links, end: rev(count) });
    return JSON.parse(new TextDecoder().decode(run(guest, new TextEncoder().encode(request))));
  };
  expect(verify(4096)).toEqual({ v: 1, ok: true, value: { tx: "4096" } });
  expect(verify(4097)).toEqual({ v: 1, ok: false, code: "LimitExceeded", details: {} });
});
