import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPlan, EngineError, PlanError, planWasmUrl } from "@mayotray/plan";
import type { CalendarInput, Ctx, Edit, Snapshot, TaskInput } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";
import { expect, it } from "vitest";

const wasm = new WebAssembly.Module(loadPlanWasm());
const plan = createPlan({ wasm });
const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const date = (day: number) => ({ year: 2026, month: 3, day });
const calendar = { start: date(6) };
const genesis = () => plan.init({ ctx, calendar }).state;
const upsert = (task: TaskInput): Edit => ({ op: "upsertTask", task });
const apply = (state: Snapshot, ...edits: Edit[]) => plan.apply({ state, baseTx: state.tx, ctx: state.ctx, edits });
const ms = (time: string) => String(Date.parse(time));

const springTransitionTzif =
  "545a696632000000000000000000000000000000000000000000000000000000000000000000000100000004ffffb9b0000045535400" +
  "545a6966320000000000000000000000000000000000000000000000000000000000000100000002000000080000000069ad1e70" +
  "01ffffb9b00000ffffc7c0010445535400454454000a0a";

it("opens the packaged zero-import guest from Node or browser bytes", async () => {
  assert(planWasmUrl);
  expect(planWasmUrl.href).toBe(import.meta.resolve("@mayotray/plan/wasm/plan.wasm"));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  const bytes = await new Response(readFileSync(planWasmUrl)).arrayBuffer();
  expect(createPlan({ wasm: bytes }).info()).toEqual({
    abi: 1, schema: 1, kit: "mayotray.plan", hooks: [],
    capabilities: ["apply", "compare", "fork", "init", "schedule", "transition", "validate"],
  });
  expect(() => createPlan({ wasm: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) })).toThrow(EngineError);
  expect(() => plan.schedule({ state: genesis(), op: "info" } as never)).toThrow(PlanError);
});

it("skips a Monday holiday and keeps the shift at 09:00 local across spring DST", () => {
  const zonedCtx = { ...ctx, timeZone: "America/New_York", tzVersion: "spring-example" };
  const zonedCalendar: CalendarInput = {
    ...calendar, tzif: springTransitionTzif, holidaySets: [{ id: "office", dates: [date(9)] }],
  };
  const base = plan.init({ ctx: zonedCtx, calendar: zonedCalendar }).state;
  const { state } = apply(base, upsert({ id: "work", durationDays: 1 }),
    upsert({ id: "launch", dependencies: [{ from: "work", kind: "FS" }] }));
  expect(state.calendar).toMatchObject({ startHour: 9, hoursPerDay: 8, workweek: ["mo", "tu", "we", "th", "fr"] });
  expect(state.tasks[0]).toMatchObject({ id: "launch", durationHours: 0, dependencies: [{ lag: 0 }] });
  expect(plan.schedule({ state })).toMatchObject({
    makespan: 8,
    finishMs: ms("2026-03-10T13:00Z"),
    criticalEdges: [{ from: "work", kind: "FS", to: "launch" }],
    tasks: [
      { id: "launch", earlyStart: { hour: 8, ms: ms("2026-03-10T13:00Z") } },
      {
        id: "work", earlyStart: { hour: 0, ms: ms("2026-03-06T14:00Z") },
        earlyFinish: { hour: 8, ms: ms("2026-03-06T22:00Z") },
      },
    ],
  });
  expect(() => plan.compare({ baseline: state, state: apply(state, { op: "setCalendar", calendar: {
    ...zonedCalendar, holidaySets: [],
  } }).state })).toThrowError(expect.objectContaining({ code: "InvalidCalendar" }));
});

it("distinguishes all four endpoint constraints and preserves over-allocation above u32", () => {
  const crew = { id: "crew", capacity: 0xffff_ffff };
  const assignments = [{ resource: crew.id, units: crew.capacity }];
  const { state } = apply(genesis(),
    upsert({ id: "ss", durationHours: 2, assignments, dependencies: [{ from: "driver", kind: "SS", lag: 2 }] }),
    upsert({ id: "sf", durationHours: 2, dependencies: [{ from: "driver", kind: "SF", lag: 4 }] }),
    upsert({ id: "fs", durationHours: 2, dependencies: [{ from: "driver", kind: "FS", lag: 1 }] }),
    upsert({ id: "ff", durationHours: 3, dependencies: [{ from: "driver", kind: "FF", lag: -1 }] }),
    upsert({ id: "driver", durationDays: 1, assignments }),
    { op: "upsertResource", resource: crew });
  const result = plan.schedule({ state });
  expect(result.tasks.map(task => [task.id, task.earlyStart.hour, task.earlyFinish.hour])).toEqual([
    ["driver", 0, 8], ["ff", 4, 7], ["fs", 9, 11], ["sf", 2, 4], ["ss", 2, 4],
  ]);
  expect(result.criticalEdges).toEqual([{ from: "driver", kind: "FS", to: "fs" }]);
  expect(result.conflicts).toEqual([{
    resource: "crew", capacity: 4294967295, units: 8589934590,
    startMs: ms("2026-03-06T11:00Z"), endMs: ms("2026-03-06T13:00Z"),
  }]);
});

it("returns stable cycle witnesses and preserves the state on invalid or stale edits", () => {
  const base = genesis();
  const cyclic = [
    upsert({ id: "c", dependencies: [{ from: "b", kind: "SS", lag: -2 }] }),
    upsert({ id: "a", dependencies: [{ from: "c", kind: "FS" }] }),
    upsert({ id: "b", dependencies: [{ from: "a", kind: "FF" }] }),
  ];
  for (const edits of [cyclic, cyclic.toReversed()]) {
    expect(() => apply(base, ...edits)).toThrowError(expect.objectContaining({
      code: "CycleDetected", details: { witness: ["a", "b", "c", "a"] },
    }));
  }
  expect(() => plan.apply({ state: base, baseTx: "1", ctx, edits: [] })).toThrowError(expect.objectContaining({
    code: "Conflict", details: { headTx: "0" },
  }));
  expect(() => apply(base, upsert({
    id: "late", durationHours: 4, constraint: { kind: "FNLT", at: { date: date(6), hour: 10 } },
  }))).toThrowError(expect.objectContaining({ code: "InfeasibleConstraint", details: { task: "late" } }));
  expect(plan.validate({ state: base })).toEqual({ tx: "0" });
  expect(base.tasks).toEqual([]);
});

it("preserves decimal context and transaction values and round-trips sparse rows", () => {
  const exactCtx = { ...ctx, clockMs: "-9223372036854775808", seed: "9223372036854775807" };
  const base = { ...plan.init({ ctx: exactCtx, calendar }).state, tx: "18446744073709551614" };
  const { state, diff } = apply(base, upsert({ id: "z" }), upsert({ id: "Z" }),
    { op: "upsertResource", resource: { id: "crew", capacity: 100 } });
  expect(state.ctx).toEqual(exactCtx);
  expect(state.tx).toBe("18446744073709551615");
  expect(diff).toMatchObject({ baseTx: base.tx, tx: state.tx });
  expect(() => apply(state)).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
  const rows = plan.toRows(state);
  expect(rows.map(row => [row.relation, row.key])).toEqual([
    ["calendar", "[]"], ["meta", "[]"], ["resource", '["crew"]'], ["task", '["Z"]'], ["task", '["z"]'],
  ]);
  expect(plan.fromRows(rows.toReversed())).toEqual(state);
  expect(() => plan.fromRows([...rows, rows[0]!])).toThrow(TypeError);
  expect(() => plan.fromRows(rows.slice(1))).toThrow(TypeError);
  expect(() => plan.fromRows(rows.map(row => row.relation === "task" ? { ...row, key: "[]" } : row))).toThrow(TypeError);
  expect(plan.fork({ state }).state).toEqual({ ...state, tx: "0" });
});
