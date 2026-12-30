import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableRates, type Edit } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

it("replays retroactive rates from a measured slice and notifies only affected Link selectors", async () => {
  const storage = new MemoryStorage();
  const doc = "catalog";
  const live = createDurableRates({ wasm: compileBuild(loadRatesWasm()), store: {
    storage, doc, actor: "analyst", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ({ clockMs: "1000", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  } });
  const version = (effectiveFromMs: string, unitRateMinor: string): Edit => ({ op: "append", table: {
    id: "parts", currency: "USD", taxRules: [],
    rules: [{ id: "unit", priority: 1, dimensions: {}, effectiveFromMs, price: { mode: "flat_unit", unitRateMinor } }],
  } });
  await live.create({ requestId: "init" });
  await live.apply({ requestId: "list", baseTx: "0", edits: [version("0", "100"), version("100", "130")] });
  const start = await live.pin();
  await live.apply({ requestId: "correction", baseTx: start.tx, edits: [version("50", "120")] });
  const end = await live.pin();
  const terms = { tableId: "parts", currency: "USD", asOfMs: "60", rounding: "half_up", taxRounding: "per_line",
    lines: [{ id: "one", qty: "1", qtyScale: "1", dimensions: {} }] } as const;
  expect((await live.evaluateQuote({ ...terms, at: start.tx })).totalMinor).toBe("100");
  expect((await live.evaluateQuote(terms)).totalMinor).toBe("120");
  expect((await live.evaluateQuote({ ...terms, asOfMs: "100" })).totalMinor).toBe("130");
  expect((await live.evaluateTax({ ...terms, lines: [{ id: "a", baseMinor: "100", dimensions: {} }] })).taxMinor).toBe("0");
  const before = storage.exportBytes();
  const { revision, state } = await live.reexecute(await live.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(state).toEqual((await live.snapshot()).state);
  const diff = (await live.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["quote", "taxTotal"].map(id => ({
    id, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.rates", key: `${id}/parts` } } },
    target: { doc: "order", element: { named: { namespace: "prices", key: id } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id)).toEqual(["quote"]);
});
