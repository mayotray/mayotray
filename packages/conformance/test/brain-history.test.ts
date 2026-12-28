import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { canonical, run } from "@mayotray/host";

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
