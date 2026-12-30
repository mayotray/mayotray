import { expect, it } from "vitest";
import { run } from "@mayotray/host";
import { createQueue, fromRows, toRows } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";

const wasm = new WebAssembly.Module(loadQueueWasm());
const kit = createQueue({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ ctx });

function apply(metadata) {
  const edits = [{ op: "enqueue", item: { id: "a", createdAtMs: 0, priority: 0, requiredSkills: [], metadata } }];
  const frame = JSON.stringify({ v: 1, op: "apply", ctx, state, baseTx: "0", edits });
  return new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
}

it("returns the same raw refusal for either metadata key order", () => {
  expect(JSON.parse(apply({ a: "ok" })).ok).toBe(true);
  const z = "z".repeat(513), a = "a".repeat(514);
  const invalid = apply({ "!": "x", z });
  expect(JSON.parse(invalid)).toMatchObject({ ok: false, code: "LimitExceeded" });
  expect(apply({ z, "!": "x" })).toBe(invalid);
  const oversized = apply({ a, z });
  expect(JSON.parse(oversized)).toMatchObject({ ok: false, code: "LimitExceeded", details: { observed: 514 } });
  expect(apply({ z, a })).toBe(oversized);
});

it("carries stopped response and active resolution service across calendar replacement and repeated reopens", () => {
  const itemId = "case";
  const calendar = startMs => ({ id: "hours", intervals: [{ startMs, endMs: 100 }] });
  const commit = (state, ...edits) => kit.apply({ state, ctx, baseTx: state.tx, edits }).state;
  const sla = (state, asOfMs) => kit.sla({ state, itemId, asOfMs });
  const dispatch = atMs => ({ op: "dispatch", atMs, policy: { mode: "fifo" } });
  const reopen = atMs => ({ op: "reopen", itemId, atMs, resetSla: false });
  const initial = kit.init({ ctx, calendars: [calendar(0)],
    agents: [{ id: "agent", skills: [], active: true, maxConcurrent: 1 }],
    items: [{ id: itemId, createdAtMs: 0, priority: 0, requiredSkills: [], slaPolicyId: "desk" }],
    policies: [{ id: "desk", calendarId: "hours", firstResponseTargetMs: 5, resolutionTargetMs: 10,
      escalationThresholdsBps: [5000, 10000] }],
  }).state;
  const completed = commit(initial, dispatch(0), { op: "respond", itemId, atMs: 6 }, { op: "complete", itemId, atMs: 12 });
  const frozen = sla(completed, 12);
  expect(frozen).toMatchObject({
    firstResponse: { elapsedActiveMs: 6, breached: true, dueAtMs: 5 },
    resolution: { elapsedActiveMs: 12, breached: true, dueAtMs: 10 },
  });
  const updated = commit(completed, { op: "upsertCalendar", calendar: calendar(20) });
  const resumed = commit(updated, reopen(20));
  expect(sla(resumed, 20)).toEqual(frozen);
  expect(sla(fromRows(toRows(resumed)), 20)).toEqual(frozen);
  const row = resumed.items[0];
  expect(() => kit.validate({ state: { ...resumed, items: [{ ...row, slaCarry: { ...row.slaCarry, throughMs: 21 } }] } }))
    .toThrow(expect.objectContaining({ code: "InvalidSnapshot" }));
  expect(sla(resumed, 23).resolution.elapsedActiveMs).toBe(15);
  const twice = commit(resumed, dispatch(23), { op: "complete", itemId, atMs: 24 },
    { op: "upsertCalendar", calendar: calendar(0) }, reopen(30));
  expect(sla(twice, 31)).toMatchObject({ firstResponse: frozen.firstResponse,
    resolution: { elapsedActiveMs: 17, dueAtMs: 10, breached: true } });

  const early = commit(initial, dispatch(0), { op: "complete", itemId, atMs: 3 },
    { op: "upsertCalendar", calendar: calendar(20) }, reopen(20));
  expect(sla(early, 22)).toMatchObject({ firstResponse: { elapsedActiveMs: 3, dueAtMs: 5 },
    resolution: { elapsedActiveMs: 5, remainingActiveMs: 5, dueAtMs: 27 } });
});
