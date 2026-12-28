import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  canonical, createDurableHost, createWasmBrainPort, loadEngine, MemoryStorage, parseCanonical,
  type JournalDiff, type Kit,
} from "@mayotray/host";
import { buildNativeOracle } from "./native-oracle.js";

const tzVersion = readFileSync("/usr/share/zoneinfo/tzdata.zi", "utf8").split("\n", 1)[0]!.replace("# version ", "");
const ctx = { clockMs: "0", seed: "1", timeZone: "America/New_York", tzVersion };
const cwd = mkdtempSync(join(tmpdir(), "mayotray-plan-"));
let native: string;
const module = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/plan/wasm/plan.wasm"))));
const engine = loadEngine(module);
const tzif = readFileSync(`/usr/share/zoneinfo/${ctx.timeZone}`).toString("hex");

afterAll(() => rmSync(cwd, { recursive: true, force: true }));

beforeAll(() => {
  native = buildNativeOracle(cwd, "plan_probe", ["abi", "calendar", "plan"], `namespace mayotray.plan_probe
pub fn main() fails { std.sys.IoError, std.Malformed } {
    provide { std.sys.Host } {
        let input = std.sys.Stdio.read_all_bytes(16777216)?.to_str()?
        for line in input.lines() {
            std.sys.Stdio.write_out(mayotray.plan.dispatch(line))?
            std.sys.Stdio.write_out("\\n")?
        }
    }
}`);
}, 250_000);

function call<T>(op: string, args: object): T {
  const reply = engine.run({ v: 1, op, ...args });
  if (!reply.ok) throw new Error(canonical(reply));
  return reply.value as T;
}

const date = (month: number, day: number) => ({ year: 2026, month, day });
const calendar = (fall: boolean) => ({
  start: fall ? date(10, 30) : date(3, 6), startHour: 9, hoursPerDay: 8, tzif,
  workweek: ["mo", "tu", "we", "th", "fr"],
  holidaySets: [{ id: "office", dates: [fall ? date(11, 2) : date(3, 9)] }],
});
const resources = [{ id: "crew", capacity: 100 }, { id: "rig", capacity: 2 }];
type Dependency = { from: string; kind: string; lag: number };
type Task = {
  id: string; durationDays: number; durationHours: number; delayHours: number;
  dependencies: Dependency[]; assignments: { resource: string; units: number }[];
};
const snapshot = (tasks: Task[], fall: boolean) => ({
  ctx, calendar: calendar(fall), engine: "mayotray.plan/1", schema: 1, tx: "0", tasks, resources,
});

it("exposes exactly the six portable ABI exports and validates info", () => {
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(Object.fromEntries(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))).toEqual({
    memory: "memory", __wasm_call_ctors: "function", blood_alloc: "function", blood_free: "function",
    __blood_last_trap_ptr: "function", mayotray_run: "function",
  });
  expect(engine.info).toEqual({
    abi: 1, capabilities: ["apply", "compare", "fork", "init", "schedule", "transition", "validate"],
    hooks: [], kit: "mayotray.plan", schema: 1,
  });
  expect(engine.run({ op: "info", v: 1 }, { initialOutputCapacity: 1 })).toEqual({ ok: true, v: 1, value: engine.info });
  expect(engine.run({ op: "info", v: 2 })).toMatchObject({ ok: false, code: "UnsupportedVersion" });
  expect(engine.run({ op: "info", v: 1, extra: 1 })).toMatchObject({ ok: false, code: "InvalidRequest" });
  const { state } = call<{ state: unknown }>("init", { calendar: calendar(false), ctx });
  expect(call("validate", { state })).toEqual({ tx: "0" });
});

function randomDag(seed: number): Task[] {
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const count = 9 + draw(6);
  const ids = Array.from({ length: count }, (_, i) => `t${String(i).padStart(2, "0")}`);
  const order: Task[] = [];
  while (ids.length) {
    const i = order.length;
    const dependencies: Dependency[] = [];
    for (const [j, task] of order.entries()) {
      if (draw(4) === 0 || (j === i - 1 && i % 3 !== 0)) {
        dependencies.push({ from: task.id, kind: ["FS", "FF", "SS", "SF"][draw(4)]!, lag: draw(19) - 7 });
      }
    }
    dependencies.sort((a, b) => a.from.localeCompare(b.from));
    const hours = i === 0 ? 16 : (i % 5 === 4 ? 0 : 1 + draw(18));
    order.push({
      id: ids.splice(draw(ids.length), 1)[0]!, durationDays: Math.floor(hours / 8), durationHours: hours % 8,
      delayHours: draw(5), dependencies,
      assignments: [{ resource: "crew", units: 20 + draw(71) }, { resource: "rig", units: 1 + draw(2) }],
    });
  }
  return order.sort((a, b) => a.id.localeCompare(b.id));
}

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const localHour = new Intl.DateTimeFormat("en-US", { timeZone: ctx.timeZone, hourCycle: "h23", hour: "2-digit" });
function calendarOracle(input: ReturnType<typeof calendar>) {
  const utc = ({ year, month, day }: ReturnType<typeof date>) => Date.UTC(year, month - 1, day);
  const holidays = new Set(input.holidaySets.flatMap(set => set.dates.map(utc)));
  const days: number[] = [];
  let cursor = utc(input.start);
  return (hour: number, finish = false) => {
    const index = Math.floor((finish && hour ? hour - 1 : hour) / 8);
    while (days.length <= index) {
      if (![0, 6].includes(new Date(cursor).getUTCDay()) && !holidays.has(cursor)) {
        const noon = cursor + 12 * hourMs;
        days.push(noon + (9 - Number(localHour.format(noon))) * hourMs);
      }
      cursor += dayMs;
    }
    return { hour, ms: String(days[index]! + (hour - index * 8) * hourMs) };
  };
}

function oracle(state: ReturnType<typeof snapshot>) {
  const { tasks } = state;
  const instant = calendarOracle(state.calendar);
  const duration = tasks.map(t => t.durationDays * 8 + t.durationHours);
  const rules = tasks.flatMap(({ dependencies, delayHours }, to) => dependencies.map(({ from, kind, lag }) => {
    const pred = tasks.findIndex(t => t.id === from);
    return {
      pred, to, kind,
      slack: (s: number[]) => {
        const source = s[pred]! + (kind[0] === "F" ? duration[pred]! : 0);
        const target = s[to]! + (kind[1] === "F" ? duration[to]! : 0);
        return target - source - lag - delayHours;
      },
    };
  }));
  const relax = (starts: number[]) => {
    for (let pass = 0; pass < tasks.length; pass++) {
      let changed = false;
      for (const rule of rules) {
        const gap = rule.slack(starts);
        if (gap < 0) {
          starts[rule.to] = starts[rule.to]! - gap;
          changed = true;
        }
      }
      if (!changed) return starts;
    }
    throw new Error("cycle in oracle input");
  };
  const span = (starts: number[]) => Math.max(...starts.map((s, i) => s + duration[i]!));
  const early = relax(tasks.map(t => t.delayHours));
  const makespan = span(early);
  const timings = tasks.map(({ id }, i) => {
    const start = early[i]!, d = duration[i]!;
    let totalFloat = 0, freeFloat = 0;
    for (let delay = 1; delay <= makespan - start - d; delay++) {
      const shifted = early.with(i, start + delay);
      if (rules.every(rule => rule.slack(shifted) >= 0)) freeFloat = delay;
      if (span(relax(shifted)) > makespan) break;
      totalFloat = delay;
    }
    return {
      id, earlyStart: instant(start), earlyFinish: instant(start + d, d > 0),
      lateStart: instant(start + totalFloat), lateFinish: instant(start + totalFloat + d, d > 0),
      freeFloat, totalFloat, isCritical: totalFloat === 0,
    };
  });
  const criticalTasks = timings.filter(t => t.isCritical).map(t => t.id);
  const criticalEdges = rules.filter(rule => timings[rule.pred]!.isCritical && timings[rule.to]!.isCritical &&
    rule.slack(early) === 0).map(({ pred, to, kind }) => ({ from: tasks[pred]!.id, kind, to: tasks[to]!.id }));
  const conflicts = [];
  for (const { id, capacity } of state.resources) {
    const load = Array<number>(makespan).fill(0);
    tasks.forEach((task, i) => {
      const units = task.assignments.find(a => a.resource === id)?.units ?? 0;
      for (let h = early[i]!; h < early[i]! + duration[i]!; h++) load[h] = load[h]! + units;
    });
    for (let h = 0; h < makespan;) {
      const units = load[h]!;
      const first = h++;
      while (h % 8 && h < makespan && load[h] === units) h++;
      if (units > capacity) conflicts.push({
        resource: id, capacity, units, startMs: instant(first).ms, endMs: instant(h, true).ms,
      });
    }
  }
  const finishMs = String(Math.max(...timings.map(t => Number(t.earlyFinish.ms))));
  return { tasks: timings, makespan, finishMs, conflicts, criticalTasks, criticalEdges };
}

function nativeReplies(frames: object[]) {
  return execFileSync(native, [], {
    encoding: "utf8", input: frames.map(frame => canonical(frame)).join("\n"), maxBuffer: 16 * 1024 * 1024,
  }).trimEnd().split("\n").map(line => parseCanonical(line));
}

it("matches independent hourly sensitivity, ICU date and resource oracles on 64 DAGs in native Blood and Wasm", () => {
  const frames = Array.from({ length: 64 }, (_, i) => ({
    op: "schedule", v: 1, state: snapshot(randomDag(0x6d2b79f5 ^ (i * 7919)), i % 2 === 1),
  }));
  const replies = nativeReplies(frames);
  expect(replies).toHaveLength(frames.length);
  const coverage = new Set<string>();
  for (const [i, frame] of frames.entries()) {
    const expected = { v: 1, ok: true, value: oracle(frame.state) };
    for (const task of frame.state.tasks) {
      for (const edge of task.dependencies) coverage.add(edge.kind + (edge.lag < 0 ? "-" : "+"));
    }
    expect(replies[i], `native case ${i}`).toEqual(expected);
    expect(engine.run(frame), `Wasm case ${i}`).toEqual(expected);
  }
  expect(coverage.size).toBe(8);
}, 30_000);

it("reports the same closed cycle even with competing SCCs and permuted edits", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const { state } = call<{ state: unknown }>("init", { calendar: calendar(false), ctx });
  const edits = ids.map((id, i) => ({
    op: "upsertTask", task: { id, dependencies: [{ from: ["b", "c", "a", "e", "d"][i], kind: "SS", lag: -2 }] },
  }));
  const frames = edits.map((_, i) => ({
    op: "apply", v: 1, ctx, state, baseTx: "0", edits: [...edits.slice(i), ...edits.slice(0, i)],
  }));
  const expected = { v: 1, ok: false, code: "CycleDetected", details: { witness: ["a", "c", "b", "a"] } };
  expect(nativeReplies(frames)).toEqual(frames.map(() => expected));
  for (const frame of frames) expect(engine.run(frame)).toEqual(expected);
});

it("respects pinned endpoints, rejects invalid work dates and fails closed at the project horizon", () => {
  const at = (day: number, hour: number) => ({ date: date(3, day), hour });
  const task = (id: string, kind: string, day: number, hour: number) =>
    ({ id, durationHours: 2, constraint: { kind, at: at(day, hour) } });
  const tasks = [task("a", "SNET", 10, 10), task("b", "FNLT", 6, 12), task("c", "MFO", 10, 16), task("d", "MSO", 10, 9)];
  const state = { ...snapshot([], false), tasks };
  const frame = { op: "schedule", v: 1, state };
  const sunday = (fall: boolean) => ({
    ...frame, state: {
      ...state,
      calendar: { ...calendar(fall), workweek: ["su"], startHour: 0, hoursPerDay: 6 },
      tasks: [{ id: "a", durationHours: 1, constraint: {
        kind: "FNLT", at: { date: fall ? date(11, 1) : date(3, 8), hour: fall ? 1 : 2 },
      } }],
    },
  });
  const frames = [frame,
    { ...frame, state: { ...state, tasks: [task("a", "MSO", 9, 9)] } },
    { ...frame, state: { ...state, tasks: [task("a", "FNLT", 6, 10)] } },
    { ...frame, state: { ...state, tasks: [{ id: "a", durationDays: 2049 }] } },
    { ...frame, state: { ...state, tasks: [{ id: "a", dependencies: [{ kind: "FS", from: "a" }] }] } },
    { ...frame, state: { ...state, calendar: { ...state.calendar, tzif: "00" } } },
    sunday(false), sunday(true),
  ];
  const replies = frames.map(request => engine.run(request));
  expect(nativeReplies(frames)).toEqual(replies);
  expect(replies).toMatchObject([
    { ok: true, value: { makespan: 15, tasks: [
      { earlyStart: { hour: 9 }, lateStart: { hour: 13 }, totalFloat: 4 },
      { earlyStart: { hour: 0 }, lateFinish: { hour: 3 }, totalFloat: 1 },
      { earlyFinish: { hour: 15 }, totalFloat: 0 },
      { earlyStart: { hour: 8 }, totalFloat: 0 },
    ] } },
    { ok: false, code: "InvalidDate" },
    { ok: false, code: "InfeasibleConstraint", details: { task: "a" } },
    { ok: false, code: "LimitExceeded" },
    { ok: false, code: "CycleDetected", details: { witness: ["a", "a"] } },
    { ok: false, code: "InvalidZone" },
    { ok: false, code: "InvalidDate" },
    { ok: false, code: "InvalidDate" },
  ]);
});

type State = { tx: string; tasks: { id: string }[] };
type Delta = {
  baseline: ReturnType<typeof oracle>; current: ReturnType<typeof oracle>; makespanDelta: number;
  delayedMilestones: { id: string; finishDelta: number; startDelta: number }[];
  enteredCritical: string[]; leftCritical: string[];
};
function open(storage: MemoryStorage, doc: string) {
  const brain = createWasmBrainPort(new WebAssembly.Module(
    readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ));
  const kit: Kit<State, object, JournalDiff> = {
    init: ({ ctx }) => call("init", { ctx, calendar: calendar(false) }),
    validate: input => call("validate", input),
    apply: input => call("apply", input),
    transition: input => call("transition", input),
    fork: input => call("fork", input),
    toRows: ({ tasks, ...meta }) => [
      { relation: "project", key: canonical("meta"), body: canonical(meta) },
      ...tasks.map(task => ({ relation: "tasks", key: canonical(task.id), body: canonical(task) })),
    ],
    fromRows: rows => ({
      ...parseCanonical(rows.find(row => row.relation === "project")!.body) as Omit<State, "tasks">,
      tasks: rows.filter(row => row.relation === "tasks").map(row => parseCanonical(row.body) as { id: string }),
    }),
  };
  return createDurableHost({
    doc, actor: "planner", storage, kit, brain, engine: "mayotray.plan/1", build: "test", tier: "plan",
    sampleContext: () => ctx, authorize: () => true,
  });
}

it("replays baseline, slippage, resource conflicts and a forked what-if through mayotray.brain", async () => {
  const storage = new MemoryStorage();
  const doc = "build";
  const host = open(storage, doc);
  await host.create({ requestId: "genesis" });
  const task = { id: "a", durationHours: 4, assignments: [{ resource: "crew", units: 60 }] };
  const release = { id: "release", dependencies: [{ from: "b", kind: "FS" }, { from: "a", kind: "FS" }] };
  const upsert = (task: object) => ({ op: "upsertTask", task });
  await host.apply({
    requestId: "base", baseTx: "0", edits: [
      upsert(release), upsert(task), upsert({ ...task, id: "b", durationDays: 1, durationHours: 0 }),
      { op: "upsertResource", resource: resources[0] },
    ],
  });
  const baseline = (await host.read()).state;
  expect(baseline.tasks.map(t => t.id)).toEqual(["a", "b", "release"]);
  const delayed = {
    requestId: "actual", baseTx: "1", edits: [upsert({
      ...task, progress: 100, actualStart: { date: date(3, 6), hour: 9 }, actualFinish: { date: date(3, 10), hour: 11 },
    })],
  };
  const receipt = await host.apply(delayed);
  const restarted = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open(restarted, doc);
  expect(await cold.apply(delayed)).toBe(receipt);
  expect((await cold.read({ at: "1" })).state).toEqual(baseline);
  const state = (await cold.read()).state;
  const changes = (await cold.changesSince({ tx: "1" })).changes;
  const named = (key: string, scope = "task") => ({ element: { named: { key, namespace: `mayotray.plan.${scope}` } } });
  expect(changes).toEqual([{ tx: "2", diff: {
    v: 1, baseTx: "1", tx: "2", changedInputs: [named("a")],
    recomputedDependents: [named("b"), named("release"), named("conflicts", "project"), named("criticalPath", "project")],
  } }]);
  const delta = call<Delta>("compare", { baseline, state });
  expect(delta).toMatchObject({
    enteredCritical: ["a"], leftCritical: ["b"], makespanDelta: 2,
    progressChanges: [{ id: "a", before: 0, after: 100 }],
    delayedMilestones: [{ id: "release", startDelta: 2, finishDelta: 2 }],
    baseline: { makespan: 8, criticalEdges: [{ from: "b", kind: "FS", to: "release" }] },
    current: { makespan: 10, criticalEdges: [{ from: "a", kind: "FS", to: "release" }] },
  });
  const conflict = {
    capacity: 100, units: 120, resource: "crew", startMs: String(Date.parse("2026-03-06T14:00Z")),
    endMs: String(Date.parse("2026-03-06T22:00Z")),
  };
  expect(delta.baseline.conflicts).toEqual([{ ...conflict, endMs: String(Date.parse("2026-03-06T18:00Z")) }]);
  expect(delta.current.conflicts).toEqual([conflict]);
  expect(delta.current.finishMs).toBe(String(Date.parse("2026-03-10T15:00Z")));
  expect(nativeReplies([{ op: "compare", v: 1, baseline, state }])).toEqual([{ ok: true, v: 1, value: delta }]);
  await cold.fork({ requestId: "scenario", at: "1", target: "what-if" });
  const scenario = open(restarted, "what-if");
  await scenario.apply({ requestId: "delay", baseTx: "0", edits: [upsert({ ...task, delayHours: 6 })] });
  const simulated = call<Delta>("compare", { baseline, state: (await scenario.read()).state });
  expect(simulated.delayedMilestones).toEqual(delta.delayedMilestones);
  expect(simulated.current.conflicts).toEqual([{ ...conflict, startMs: String(Date.parse("2026-03-06T20:00Z")) }]);
  expect((await cold.read()).state).toEqual(state);
  await cold.revertTo({ requestId: "restore", baseTx: "2", tx: "1" });
  expect((await cold.read()).state).toEqual({ ...baseline, tx: "3" });
});
