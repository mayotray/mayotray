import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableReconcile, type Edit, type Rule } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";

it("replays the measured journal and invalidates only participating open balances", async () => {
  const storage = new MemoryStorage();
  const doc = "payments";
  const client = createDurableReconcile({ wasm: compileBuild(loadReconcileWasm()), store: {
    storage, doc, actor: "reviewer", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  } });
  const payment = { dateMs: "0", amountMinor: "9007199254740993", currency: "USD" };
  const edits: Edit[] = [{ op: "addItems", items: [
    { ...payment, side: "left", id: "bank" },
    { ...payment, side: "right", id: "invoice", amountMinor: "9007199254740994" },
    { ...payment, side: "right", id: "other", amountMinor: "-45" },
  ] }];
  await client.create({ requestId: "new" });
  await client.apply({ requestId: "items", baseTx: "0", edits });
  const start = await client.pin();
  const rules: Rule[] = [{ id: "adjust", kind: "tolerance_1_to_1", maxDateWindowMs: "0", maxVarianceMinor: "1",
    varianceKind: "rounding" }];
  const clear = { requestId: "pay", baseTx: start.tx, edits: [{ op: "autoMatch" as const, rules }] };
  const receipt = await client.apply(clear);
  expect(await client.apply(clear)).toBe(receipt);
  const end = await client.pin();
  expect((await client.proposeMatches({ at: start.tx, rules })).proposals.length).toBe(1);
  expect(await client.toLedgerPostings({ at: start.tx })).toEqual([]);
  expect((await client.toLedgerPostings())[0]?.lines[0].amount).toBe("1");
  const before = storage.exportBytes();
  const { revision, state } = await client.reexecute(await client.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(state).toEqual((await client.snapshot()).state);
  const diff = (await client.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["invoice", "other"].map(id => ({
    id, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.reconcile", key: `open/${id}` } } },
    target: { doc: "collections", element: { named: { namespace: "balances", key: id } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id)).toEqual(["invoice"]);
});
