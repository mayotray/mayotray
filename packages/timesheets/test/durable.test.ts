import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableTimesheets, type Entry } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { ctx } from "./payroll.js";

it("replays a measured correction without live writes and invalidates both workers but not an unrelated selector", async () => {
  const storage = new MemoryStorage();
  const doc = "hours";
  const client = createDurableTimesheets({ wasm: compileBuild(loadTimesheetsWasm()), store: {
    storage, doc, actor: "reviewer", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx,
  } });
  await client.create({ requestId: "new", names: [{ weekStartDay: 1, defaultHourlyRateMinor: 2300 }] });
  const entry: Entry = { workerId: "a", workDay: 4, startMs: 0, endMs: 3600000, id: "shift", costCode: "assembly", kind: "work" };
  await client.apply({ requestId: "punch", baseTx: "0", edits: [{ op: "recordEntry", entry }] });
  const start = await client.pin();
  const fix = { requestId: "move", baseTx: start.tx, edits: [
    { op: "amendEntry" as const, actor: "reviewer", entry: { ...entry, workerId: "b" }, reason: "wrong badge" },
  ] };
  const receipt = await client.apply(fix);
  expect(await client.apply(fix)).toBe(receipt);
  const end = await client.pin();
  expect((await client.summarizePeriod({ at: start.tx })).workers[0]?.workerId).toBe("a");
  expect((await client.summarizePeriod()).workers[0]?.workerId).toBe("b");
  expect((await client.jobCostSummary()).jobs[0]?.grossPayMinor).toBe(2300);
  const stale = { at: end.tx, state: client.kit.init({ ctx }).state };
  expect((await client.summarizePeriod(stale)).workers[0]?.workerId).toBe("b");
  expect((await client.jobCostSummary(stale)).jobs[0]?.grossPayMinor).toBe(2300);
  const before = storage.exportBytes();
  const { revision, state } = await client.reexecute(await client.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(state).toEqual((await client.snapshot()).state);
  const diff = (await client.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["a", "b", "c"].map(id => ({
    id, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.timesheets", key: `worker/${id}` } } },
    target: { doc: "labor", element: { named: { namespace: "payments", key: id } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id)).toEqual(["a", "b"]);
});
