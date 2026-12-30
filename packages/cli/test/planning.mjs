import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical } from "@mayotray/host";
import { createPlan } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";
import { createQueue } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";
import { createSchedule } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";
import { createTimesheets } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { createInventory } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const apply = (kit, state, ...edits) => kit.apply({ state, ctx, baseTx: state.tx, edits });

export async function planning(run, save) {
  function preview(kit, state, edit, status, ...flags) {
    const file = save(`${state.engine.split("/")[0]}.json`, state);
    const result = run(["preview", file, "--set", canonical(edit), ...flags], "", status);
    assert.equal(readFileSync(file, "utf8"), canonical(state));
    assert.deepEqual(result.diff, apply(kit, state, edit).diff);
    return result.audit;
  }
  {
    const kit = createPlan({ wasm: loadPlanWasm() });
    const calendar = { start: { year: 2026, month: 3, day: 6 } };
    const task = task => ({ op: "upsertTask", task });
    const build = { id: "build", durationHours: 4, assignments: [{ resource: "crew", units: 1 }] };
    const { state } = apply(kit, kit.init({ ctx, calendar }).state,
      { op: "upsertResource", resource: { id: "crew", capacity: 1 } }, task(build),
      task({ id: "check", durationHours: 1, dependencies: [{ from: "build", kind: "FS" }] }),
      task({ id: "launch", dependencies: [{ from: "check", kind: "FS" }] }));
    assert.equal(run(["inspect", "-"], state).counts.dependencies, 2);
    assert.equal(run(["audit", "-"], state).counts.conflicts, 0);
    const [trace] = run(["trace", "-", "--target", "check"], state).items;
    assert.equal(trace.predecessors[0].timing.earlyFinish.hour, 4);
    assert.equal(trace.timing.isCritical, true);
    assert.deepEqual(trace.criticalEdges, kit.schedule({ state }).criticalEdges);
    const readers = run(["impact", "-", "--target", "build", "--limit", "1"], state);
    assert.deepEqual(readers.items, [{ taskId: "check" }]);
    assert.equal(readers.omitted, 1);
    const edit = task({ ...build, delayHours: 2 });
    const impact = run(["impact", "-", "--target", "crew", "--set", canonical(edit)], state);
    assert.deepEqual(impact.items.slice(1).map(i => i.taskId), ["build", "check", "launch"]);
    assert.deepEqual(impact.items[0].comparison, kit.compare({ baseline: state, state: apply(kit, state, edit).state }));
    const overlap = task({ ...build, id: "review" });
    const audit = preview(kit, state, overlap, 2);
    assert.deepEqual(audit.items, kit.schedule({ state: apply(kit, state, overlap).state }).conflicts);
    const cycle = task({ ...build, dependencies: [{ from: "launch", kind: "FS" }] });
    assert.equal(run(["preview", "-", "--set", canonical(cycle)], state, 2).summary, "CycleDetected");
  }
  {
    const kit = createQueue({ wasm: loadQueueWasm() });
    const { state } = kit.init({ ctx, agents: ["a", "b"].map(id => ({ id, skills: [], maxConcurrent: 1, active: true })),
      calendars: [{ id: "shift", intervals: [{ startMs: 0, endMs: 40 }] }],
      policies: [{ id: "desk", calendarId: "shift", firstResponseTargetMs: 10, resolutionTargetMs: 30, escalationThresholdsBps: [5000] }],
      items: [{ id: "case", createdAtMs: 0, requiredSkills: [], priority: 1, slaPolicyId: "desk" }] });
    assert.equal(run(["inspect", "-"], state).counts.depth, 1);
    assert.equal(run(["audit", "-", "--time", "10"], state, 2).counts.firstResponseBreaches, 1);
    assert.equal(run(["trace", "-", "--target", "case"], state).items[1].resolution.dueAtMs, 30);
    assert.equal(run(["impact", "-", "--target", "desk"], state).items[0].itemId, "case");
    assert.equal(preview(kit, state, { op: "cancel", itemId: "case", atMs: 5 }, 0).counts.depth, 0);
    const active = apply(kit, state, { op: "dispatch", atMs: 1, policy: { mode: "fifo" } }).state;
    const handoff = { op: "reassign", atMs: 6, itemId: "case", agentId: "b" };
    assert.equal(preview(kit, active, handoff, 0).counts.depth, 0);
    const moved = apply(kit, active, handoff).state;
    const trace = run(["trace", "-", "--target", "case"], moved).items;
    assert.equal(trace[0].agentId, "b");
    assert.deepEqual(trace[1], kit.sla({ state: moved, itemId: "case", asOfMs: 6 }));
    const closed = apply(kit, moved, { op: "complete", atMs: 8, itemId: "case" }).state;
    const tight = { ...closed.policies[0], firstResponseTargetMs: 1, resolutionTargetMs: 1 };
    const updated = apply(kit, closed, { op: "upsertPolicy", policy: tight }).state;
    assert.equal(run(["audit", "-"], updated).counts.resolutionBreaches, 0);
    assert.equal(preview(kit, updated, { op: "reopen", atMs: 41, itemId: "case", resetSla: false }, 2).counts.resolutionBreaches, 1);
    const empty = apply(kit, state, { op: "upsertCalendar", calendar: { id: "shift", intervals: [] } }).state;
    assert.equal(run(["trace", "-", "--target", "case"], empty).items[1].resolution.horizonExhausted, true);
  }
  {
    const kit = createSchedule({ wasm: loadScheduleWasm() });
    const job = { id: "fit", label: "Fit", durationMs: 20, requiredCapacity: 1, requiredSkills: [], priority: 0, predecessors: [] };
    const check = { ...job, id: "check", predecessors: [{ jobId: "fit", lagMs: 5 }] };
    const { state } = kit.init({ ctx, jobs: [job, check], resources: [
      { id: "crew", label: "Crew", capacity: 1, skills: [], availability: [{ startMs: 0, endMs: 50 }] },
    ] });
    assert.equal(run(["inspect", "-"], state).counts.makespanMs, 45);
    assert.equal(run(["audit", "-"], state).counts.late, 0);
    assert.equal(run(["trace", "-", "--target", "check"], state).items[1].setupStartMs, 25);
    assert.equal(run(["impact", "-", "--target", "fit"], state).items[0].jobId, "check");
    assert.equal(preview(kit, state, { op: "deleteResource", id: "crew" }, 2).counts.unscheduled, 2);
    const { state: split } = kit.init({ ctx, jobs: [
      { ...job, durationMs: 15, setupMs: 3, splitAllowed: true, minSegmentMs: 5 },
      { ...check, durationMs: 0, requiredCapacity: 0 },
    ], resources: [{
      id: "crew", label: "Crew", capacity: 1, skills: [], availability: [
        { startMs: 0, endMs: 3 }, { startMs: 5, endMs: 18 }, { startMs: 20, endMs: 40 },
      ],
    }] });
    assert.deepEqual(run(["inspect", "-"], split).items, kit.solve({ state: split }).assignments);
    assert.deepEqual(run(["trace", "-", "--target", "fit"], split).items[1].setupSkippedWindow, { startMs: 0, endMs: 3 });
  }
  {
    const kit = createTimesheets({ wasm: loadTimesheetsWasm() });
    const { state } = apply(kit, kit.init({ ctx, policy: { weekStartDay: 0, requireApproval: true } }).state,
      { op: "recordEntry", entry: { id: "shift", workerId: "alex", startMs: 0, endMs: 3600000,
        workDay: 1, hourlyRateMinor: 2100, kind: "work", costCode: "build" } });
    assert.equal(run(["inspect", "-"], state).items[0].grossPayMinor, 2100);
    assert.equal(run(["audit", "-"], state, 2).items[0].code, "Unapproved");
    assert.deepEqual(run(["trace", "-", "--target", "alex"], state).items, state.events);
    assert.deepEqual(run(["impact", "-", "--target", "alex"], state).items, kit.jobCostSummary({ state }).jobs);
    assert.equal(preview(kit, state, { op: "approveEntry", actor: "manager", entryId: "shift" }, 0).counts.flags, 0);
    const approval = { op: "approveEntries", actor: "manager", entryIds: ["shift"] };
    assert.equal(preview(kit, state, approval, 0).counts.flags, 0);
    const approved = apply(kit, state, approval).state;
    assert.deepEqual(run(["trace", "-", "--target", "alex"], approved).items, approved.events);
  }
  {
    const kit = createInventory({ wasm: loadInventoryWasm() });
    const key = { sku: "bolt", location: "east" };
    const assembly = { sku: "wheel", location: "east" };
    const ship = { action: "ship", ...key, id: "sale", quantity: "2", method: "fifo", atUtc: "0",
      cogsAccount: "cogs", inventoryAccount: "inventory" };
    const { state, diff } = apply(kit, kit.init({ ctx }).state,
      { action: "receive", ...key, location: "west", id: "lot", quantity: "9", currency: "USD", unitCost: "109" },
      { action: "transfer", id: "move", lotId: "lot", from: "west", to: "east", quantity: "8" }, ship,
      { action: "setRecipe", id: "recipe", sku: "wheel", components: [{ sku: "bolt", quantity: "4" }] },
      { action: "setReorder", id: "policy", policy: { ...key, onOrder: "0", safetyStock: "1",
        reorderPoint: "4", reorderQuantity: "10" } });
    assert.equal(run(["inspect", "-"], state).counts.bins, 2);
    assert.equal(run(["audit", "-"], state).counts.reorders, 0);
    const demand = canonical({ ...assembly, units: "2" });
    assert.equal(run(["audit", "-", "--query", demand], state, 2).items[0].shortage.shortage, "2");
    const trace = run(["trace", "-", "--target", canonical({ ...key, lotId: "lot" })], state);
    assert.deepEqual(trace.items.slice(1).map(i => i.event.id), ["move", "sale"]);
    assert.deepEqual(trace.items[2].shipment, diff.shipments[0]);
    const sale = { ...ship, id: "again", quantity: "3" };
    const [impact] = run(["impact", "-", "--target", canonical(assembly), "--query", canonical({ units: "2" }),
      "--set", canonical(sale)], state).items;
    assert.equal(impact.before.bom.shortages[0].shortage, "2");
    assert.equal(impact.after.bom.shortages[0].shortage, "5");
    assert.equal(impact.shipments[0].total, "327");
    const [bin] = run(["impact", "-", "--target", canonical(key), "--set", canonical(sale)], state).items;
    assert.deepEqual(bin.before.usedBy, ["wheel"]);
    assert.equal(bin.after.stock.available, "3");
    assert.equal(bin.after.reorder.quantity, "10");
    const hold = { action: "reserve", id: "hold", ...key, quantity: "7", allowBackorder: true };
    const audit = preview(kit, state, hold, 2, "--query", demand);
    assert.equal(audit.counts.negatives, 1);
    assert.equal(audit.counts.reorders, 1);
    assert.equal(audit.counts.shortages, 1);
    const invalid = { ...hold, allowBackorder: false };
    assert.equal(run(["preview", "-", "--set", canonical(invalid)], state, 2).summary, "Shortage");
  }
}
