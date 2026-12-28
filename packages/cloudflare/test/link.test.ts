import { loadLinkWasm } from "@mayotray/link/node";
import { expect, expectTypeOf, it } from "vitest";
import { createWasmLinkPort } from "../src/index.js";
import type { LinkSpec } from "../src/index.js";

it("accepts Wasm bytes in options without replacing the compiled-module signature", () => {
  const wasm = loadLinkWasm();
  expectTypeOf<Parameters<typeof createWasmLinkPort>>().toEqualTypeOf<[module: WebAssembly.Module]>();
  expect(createWasmLinkPort({ wasm }).info()).toEqual(createWasmLinkPort(new WebAssembly.Module(wasm)).info());
});

it("uses the public Link client for observations and Cut settlement", () => {
  const link = createWasmLinkPort(new WebAssembly.Module(loadLinkWasm()));
  const cell = (col: number) => ({ sheetCell: { sheetId: 1, row: 1, col } });
  const spec: LinkSpec = {
    id: "mirror", enabled: true, mode: "push", transform: "",
    source: { doc: "source", element: cell(1) }, target: { doc: "target", element: cell(2) },
  };
  const rev = (tx: string) => ({ tx, digest: tx.repeat(64), engine: "mayotray.sheet/1" });
  const targetRev = rev("1");
  const state = link.recordDelivery({
    state: link.add({ state: link.init(), link: spec }), linkId: spec.id, sourceRev: rev("1"),
    outcome: { kind: "applied", targetTx: targetRev.tx, targetRev },
  });
  const sourceRev = rev("2");
  const members = [
    { doc: "source", tx: sourceRev.tx, digest: sourceRev.digest },
    { doc: "target", tx: targetRev.tx, digest: targetRev.digest },
  ];
  expect(link.checkCut({ state, members })).toMatchObject({ settled: false, blockers: [{ reason: "unobserved" }] });
  const observed = link.ackObserved({ state, linkId: spec.id, sourceRev, changes: [{ element: cell(3) }] });
  expect(observed.cursors[0]?.observedThrough).toEqual(sourceRev);
  expect(link.checkCut({ state: observed, members })).toEqual({ consistent: true, settled: true, blockers: [] });
  expect(link.staleTargets({ state: observed, sourceHeads: [{ doc: "source", revision: sourceRev }] })).toEqual([]);
});
