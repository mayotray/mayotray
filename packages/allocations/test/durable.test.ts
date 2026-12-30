import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableAllocations, toRows, type Edit } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";

it("replays measured revisions read-only and invalidates only changed open periods", async () => {
  const storage = new MemoryStorage();
  const doc = "contract";
  const client = createDurableAllocations({ wasm: compileBuild(loadAllocationsWasm()), store: {
    storage, doc, actor: "operator", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  } });
  const scheduleId = "support";
  const plan = { method: "even_periods", targetTotalMinor: "1000", remainderPolicy: "last_period" } as const;
  const periods = ["one", "two", "three"].map((periodId, i) => ({ periodId, startMs: String(i), endMs: String(i + 1) }));
  const edits: Edit[] = [{ op: "createSchedule", currency: "USD", scheduleId, plan, periods }];
  await client.create({ requestId: "new" });
  await client.apply({ requestId: "start", baseTx: "0", edits });
  const basisRows = toRows((await client.read()).state);
  await client.apply({ requestId: "post", baseTx: "1", edits: [{ op: "markPosted", scheduleId, periodId: "one" }] });
  expect(toRows((await client.read()).state).filter(r => r.relation === "revision"))
    .toEqual(basisRows.filter(r => r.relation === "revision"));
  const start = await client.pin();
  const modify = { requestId: "upgrade", baseTx: start.tx, edits: [{ op: "modifySchedule" as const, scheduleId,
    plan: { ...plan, targetTotalMinor: "2000" }, periods: periods.slice(1) }] };
  const receipt = await client.apply(modify);
  expect(await client.apply(modify)).toBe(receipt);
  const end = await client.pin();
  expect((await client.getSchedule({ scheduleId, at: start.tx })).targetTotalMinor).toBe("1000");
  expect((await client.toLedgerPostings({ scheduleId, periodId: "two" }))[0]?.lines[0].amount).toBe("833");
  const before = storage.exportBytes();
  const { revision, state } = await client.reexecute(await client.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(state).toEqual((await client.snapshot()).state);
  const diff = (await client.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["one", "two", "three"].map(id => ({
    id, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.allocations", key: `period/${scheduleId}/${id}` } } },
    target: { doc: "summary", element: { named: { namespace: "revenue", key: id } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id).sort()).toEqual(["three", "two"]);
});
