import { expect, it } from "vitest";
import { compileBuild, createWasmBrainPort, HostError, loadEngine, resolveBuild } from "../src/index.js";

it("refuses missing sources, paths, URLs and lookalike objects with Wasm loading instructions", () => {
  const url = new URL("https://example.org/kit.wasm");
  for (const source of [undefined, null, url, "kit.wasm", {}, { slice: () => [] }, 7]) {
    for (const load of [compileBuild, resolveBuild, loadEngine, createWasmBrainPort]) {
      const call = () => load(source as never);
      expect(call).toThrow(HostError);
      expect(call).toThrow(expect.objectContaining({ code: "InvalidWasmSource" }));
      expect(call).toThrow(/Uint8Array.*ArrayBuffer.*WebAssembly\.Module/);
      if (source === url) expect(call).toThrow("fetch(url)");
    }
  }
  expect(() => createWasmBrainPort({ wasm: undefined as never })).toThrow("InvalidWasmSource");
});

it("accepts byte buffers, views with offsets and precompiled modules", () => {
  const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  const padded = Uint8Array.of(1, ...bytes, 2);
  for (const source of [bytes, bytes.buffer, padded.subarray(1, 9), new DataView(padded.buffer, 1, 8)]) {
    const module = compileBuild(source);
    expect(resolveBuild(module)).toBe(module);
  }
});
