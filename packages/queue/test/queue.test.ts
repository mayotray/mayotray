import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, HostError, run } from "@mayotray/host";
import { createQueue, fromRows, QueueError, toRows, type Agent, type Edit, type Interval, type Item,
  type Routing, type Snapshot } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";
import { expect, it } from "vitest";
import { desk, oracle } from "./desk.js";
import { replay } from "./replay.js";

const wasm = new WebAssembly.Module(loadQueueWasm());
const kit = createQueue({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const agent = (id: string, maxConcurrent = 1, skills = ["review"]): Agent => ({ id, maxConcurrent, skills, active: true });
const item = (id: string, createdAtMs = 0, priority = 0): Item => ({ id, createdAtMs, priority, requiredSkills: ["review"] });
const route = (atMs: number, policy: Routing = { mode: "fifo" }): Edit => ({ op: "dispatch", atMs, policy });
const commit = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, ctx, baseTx: state.tx, edits });
const tiers = [5000, 8000, 10000];
function schedule(intervals: Interval[], start: number, first: number, resolution: number) {
  return kit.init({ ctx, agents: [agent("a")], items: [{ ...item("case", start), slaPolicyId: "desk" }],
    calendars: [{ id: "active", intervals }], policies: [{ id: "desk", calendarId: "active",
      firstResponseTargetMs: first, resolutionTargetMs: resolution, escalationThresholdsBps: tiers }] }).state;
}
function refused(fn: () => unknown, code: string) {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(HostError);
    expect(error).toBeInstanceOf(QueueError);
    expect(error).toMatchObject({ code });
    return (error as QueueError).details;
  }
  throw new Error(`Expected ${code}`);
}

it("counts only 9–5 windows, skipping a holiday and weekend across two customer waits", () => {
  const h = 3600000;
  const hour = (day: number, n: number) => Date.UTC(2026, 11, day, n);
  const windows = [23, 24, 28, 29].map(d => ({ startMs: hour(d, 9), endMs: hour(d, 17) }));
  const base = schedule(windows, hour(23, 15), 2 * h, 10 * h);
  const query = (state: Snapshot, asOfMs: number) => kit.sla({ state, itemId: "case", asOfMs });
  expect(query(base, hour(23, 17)).firstResponse).toEqual({
    dueAtMs: hour(23, 17), elapsedActiveMs: 2 * h, remainingActiveMs: 0, escalationBps: 10000, breached: true, horizonExhausted: false,
  });
  const { state: active } = commit(base, route(hour(23, 15)), { op: "respond", itemId: "case", atMs: hour(23, 16) });
  const { state: paused } = kit.pauseSla({ state: active, baseTx: "1", ctx, itemId: "case", atMs: hour(23, 16), reason: "address" });
  const frozen = query(paused, hour(24, 10));
  expect(frozen.resolution).toMatchObject({ elapsedActiveMs: h, dueAtMs: null, breached: false, horizonExhausted: false });
  expect(frozen.firstResponse).toEqual(query(active, hour(23, 16)).firstResponse);
  const { state: resumed } = kit.resumeSla({ state: paused, baseTx: "2", ctx, itemId: "case", atMs: hour(24, 10) });
  const { state } = commit(resumed,
    { op: "pauseSla", itemId: "case", atMs: hour(24, 14), reason: "receipt" },
    { op: "resumeSla", itemId: "case", atMs: hour(28, 11) });
  expect(query(state, hour(28, 11)).resolution).toEqual({
    elapsedActiveMs: 5 * h, remainingActiveMs: 5 * h, escalationBps: 5000, dueAtMs: hour(28, 16), breached: false, horizonExhausted: false,
  });
  expect(query(state, hour(28, 14)).resolution.escalationBps).toBe(8000);
  expect(query(state, hour(29, 11)).resolution).toMatchObject({ elapsedActiveMs: 13 * h, dueAtMs: hour(28, 16), breached: true });
});

it("matches a boundary-partition oracle across variable solar daylight and exhausted horizons", () => {
  const windows = [
    { startMs: -731, endMs: -230 }, { startMs: 799, endMs: 1323 }, { startMs: 2108, endMs: 2651 },
    { startMs: 3507, endMs: 4099 }, { startMs: 4099, endMs: 4215 },
  ];
  const gaps = [{ startMs: -400, endMs: 1111 }, { startMs: 1210, endMs: 2288 }, { startMs: 2445, endMs: 4017 }];
  const state = commit(schedule(windows, -567, 501, 1600), route(-567),
    ...gaps.flatMap(({ startMs, endMs }): Edit[] => [
      { op: "pauseSla", itemId: "case", atMs: startMs, reason: "review" },
      { op: "resumeSla", itemId: "case", atMs: endMs },
    ])).state;
  for (const asOfMs of [4017, 4098, 4099, 4100, 4215, 50000]) {
    const pair = kit.sla({ state, asOfMs, itemId: "case" });
    expect(pair.firstResponse).toEqual(oracle(windows, -567, asOfMs, gaps, 501, tiers));
    expect(pair.resolution).toEqual(oracle(windows, -567, asOfMs, gaps, 1600, tiers));
    expect(pair.resolution.dueAtMs).toBeNull();
  }
});

it("crosses tiers with integer precision near the coordinate limits", () => {
  const edge = 4_000_000_000_000_000;
  const target = edge - 3;
  const windows = [{ startMs: -edge, endMs: edge }];
  const state = schedule(windows, -edge, target, edge);
  for (const at of [-edge, -edge / 2 - 2, -edge / 2 - 1, -4, -3, 0, edge]) {
    const pair = kit.sla({ state, asOfMs: at, itemId: "case" });
    expect(pair.firstResponse).toEqual(oracle(windows, -edge, at, [], target, tiers));
  }
});

it("ages low priority work only in active windows and deterministically breaks ties", () => {
  const base = schedule([{ startMs: 0, endMs: 19 }, { startMs: 1000, endMs: 1100 }], 0, 30, 100);
  const { state } = commit(base, ...["b", "a"].map((id): Edit => ({
    op: "enqueue", item: { ...item(id, 1000, 2), slaPolicyId: "desk" },
  })));
  const first = (atMs: number, policy: Routing) => kit.dispatch({ state, atMs, policy }).assignments[0]?.itemId;
  const aging = { mode: "priority_with_aging", agingStepMs: 10, agingBoost: 1 } as const;
  expect(first(999, aging)).toBe("case");
  expect(first(1000, aging)).toBe("a");
  expect(first(1001, aging)).toBe("case");
  expect(first(1001, { mode: "priority" })).toBe("a");
  expect(first(1001, { mode: "fifo" })).toBe("case");
  refused(() => first(1001, { ...aging, agingStepMs: 0 }), "InvalidPolicy");
  const continuous = kit.init({ ctx, items: [item("a")] });
  refused(() => kit.dispatch({ ...continuous, atMs: 2048, policy: { ...aging, agingStepMs: 1, agingBoost: Number.MAX_SAFE_INTEGER } }), "Overflow");
});

it("rotates across transactions and distinguishes least loaded, skills, inactivity and saturation", () => {
  const a = agent("a", 2, ["review", "tax"]), b = agent("b", 4, ["review", "tax"]);
  const items = ["1", "2", "3", "4"].map(id => ({ ...item(id), requiredSkills: ["review", "tax"] }));
  const agents = [agent("z", 1, ["tax"]), b, a, { ...agent("0", 3, ["tax", "review"]), active: false }];
  const initial = kit.init({ ctx, agents, items });
  const pick = (mode: "round_robin" | "least_loaded") =>
    kit.dispatch({ ...initial, atMs: 1, policy: { mode } }).assignments.map(x => x.agentId);
  expect(pick("round_robin")).toEqual(["a", "b", "a", "b"]);
  expect(pick("least_loaded")).toEqual(["a", "b", "b", "a"]);
  const weighted = kit.init({ ctx, agents: [{ ...a, weight: 3 }, b], items });
  expect(kit.dispatch({ ...weighted, atMs: 1, policy: { mode: "least_loaded" } }).assignments[2]?.agentId).toBe("a");
  const rr = { mode: "round_robin" } as const;
  const { state } = commit(kit.init({ ctx, agents, items: [items[0]!] }).state, route(0, rr),
    { op: "complete", itemId: "1", atMs: 1 }, { op: "enqueue", item: items[1]! });
  expect(kit.dispatch({ state, atMs: 1, policy: rr }).assignments[0]?.agentId).toBe("b");
  const one = kit.init({ ctx, agents: [agent("single")], items: [item("x"), item("y"), items[0]!] });
  expect(kit.dispatch({ ...one, atMs: 0, policy: rr }).unassigned).toEqual([
    { itemId: "1", reason: "NoMatchingSkill" }, { itemId: "y", reason: "AllAgentsAtCapacity" },
  ]);
  const none = kit.init({ ctx, items: [item("x")] });
  expect(kit.dispatch({ ...none, atMs: 0, policy: rr }).unassigned[0]?.reason).toBe("NoActiveAgents");
});

it("measures wait, active resolution, agent loads and grouped backlog by current cycle", () => {
  const base = kit.init({ ctx, agents: [agent("desk", 3)], items: [
    item("a"), item("b", 1), item("c", 2), item("d", 3, -2), item("e", 4, 8), item("f", 5, 8), item("g", 100),
  ] });
  const { state } = commit(base.state, route(10), { op: "pauseSla", itemId: "a", atMs: 11, reason: "hold" },
    { op: "complete", itemId: "b", atMs: 15 }, { op: "resumeSla", itemId: "a", atMs: 16 },
    { op: "complete", itemId: "a", atMs: 20 });
  expect(kit.metrics({ state, asOfMs: 22 })).toMatchObject({
    depth: 3, bySkill: [{ skill: "review", count: 3 }], byPriority: [{ priority: 8, count: 2 }, { priority: -2, count: 1 }],
    agents: [{ agentId: "desk", activeLoad: 1, utilizationBps: 3333 }],
    waitMs: { count: 3, p50: 9, p95: 10 }, resolutionMs: { count: 2, p50: 14, p95: 15 },
  });
  const reopened = commit(state, { op: "cancel", itemId: "c", atMs: 22 }, { op: "reopen", itemId: "a", atMs: 24 });
  expect(reopened.state.items[0]).toEqual({ item: item("a"), status: "queued", openedAtMs: 24, pauses: [] });
  expect(kit.metrics({ state: reopened.state, asOfMs: 25 })).toMatchObject({ depth: 4, waitMs: { count: 1 }, resolutionMs: { count: 1 } });
});

it("distinguishes met, breached, at-risk and pending with exact attainment", () => {
  const state = schedule([{ startMs: 0, endMs: 100 }], 0, 10, 20);
  const add = (id: string, t: number): Edit => ({ op: "enqueue", item: { ...item(id, t), slaPolicyId: "desk" } });
  const next = commit(state, route(0), { op: "complete", itemId: "case", atMs: 5 },
    add("overdue", 0), add("late", 1), add("risk", 11), add("new", 19));
  expect(kit.metrics({ state: next.state, asOfMs: 21 })).toMatchObject({
    firstResponse: { met: 1, breached: 3, atRisk: 0, pending: 1, attainmentBps: 2500 },
    resolution: { met: 1, breached: 2, atRisk: 1, pending: 1, attainmentBps: 3333 },
  });
});

it("guards load, time and lifecycle invariants in atomic batches and forged snapshots", () => {
  const base = kit.init({ ctx, agents: [agent("a")], items: [item("x"), item("y")] });
  const { state } = commit(base.state, route(0), { op: "pauseSla", itemId: "x", atMs: 1, reason: "hold" }, route(2));
  const before = canonical(state);
  refused(() => commit(state, { op: "resumeSla", itemId: "x", atMs: 3 }), "CapacityExceeded");
  refused(() => commit(state, { op: "respond", itemId: "y", atMs: 1 }), "TimeRegression");
  refused(() => commit(state, { op: "complete", itemId: "y", atMs: 3 },
    { op: "respond", itemId: "y", atMs: 4 }), "InvalidTransition");
  refused(() => commit(state, { op: "pauseSla", itemId: "x", atMs: 9, reason: "extra" }), "InvalidTransition");
  refused(() => kit.validate({ state: { ...state, items: [{ ...state.items[0]!, pauses: [] }] } }), "InvalidSnapshot");
  refused(() => kit.validate({ state: { ...state, items: [{ ...state.items[1]!, agentId: "absent" }] } }), "InvalidAgent");
  expect(canonical(state)).toBe(before);
});

it("enforces bounded typed failures and exact task inputs before mutation", () => {
  const invalid = (intervals: Interval[]) => schedule(intervals, 0, 10, 20);
  refused(() => invalid([{ startMs: 1, endMs: 10 }, { startMs: 9, endMs: 30 }]), "InvalidCalendar");
  refused(() => invalid([{ startMs: 3, endMs: 3 }]), "InvalidCalendar");
  refused(() => kit.init({ ctx, agents: [agent("a", 0)] }), "InvalidAgent");
  refused(() => kit.init({ ctx, items: [item("x", 0, 0.5)] }), "InvalidRequest");
  refused(() => kit.init({ ctx, items: [{ ...item("x"), slaPolicyId: "missing" }] }), "InvalidItem");
  refused(() => kit.init({ ctx, items: [item("x"), item("x")] }), "InvalidSnapshot");
  expect(refused(() => kit.init({ ctx, items: Array(4097).fill(item("x")) }), "LimitExceeded"))
    .toEqual({ reason: "items", observed: 4097, limit: 4096 });
  expect(refused(() => kit.init({ ctx, agents: [agent("a", 1_000_001)] }), "LimitExceeded"))
    .toEqual({ reason: "maxConcurrent", observed: 1_000_001, limit: 1_000_000 });
  expect(refused(() => kit.init({ ctx, items: [{ ...item("x"), tags: ["a".repeat(97)] }] }), "LimitExceeded"))
    .toEqual({ reason: "labelBytes", observed: 97, limit: 96 });
});

it("round trips sparse rows, tracks exact selectors and rejects stale revisions", () => {
  const state = schedule([{ startMs: 0, endMs: 10 }], 0, 1, 2);
  const next = commit(state, route(1, { mode: "round_robin" }));
  expect(next.diff.changedInputs.map(c => c.element.named.key)).toEqual(["case", "round_robin"]);
  expect(next.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["dispatch", "metrics"]);
  const rows = toRows(next.state);
  expect(fromRows(rows.reverse())).toEqual(next.state);
  for (const row of rows) expect(() => fromRows([...rows, row])).toThrow(TypeError);
  expect(() => fromRows([...rows, { relation: "agent", key: "[]", body: "{}" }])).toThrow(TypeError);
  expect(refused(() => kit.apply({ state: next.state, baseTx: "0", ctx, edits: [] }), "Conflict")).toEqual({ headTx: "1" });
  expect(kit.transition({ state: next.state, baseTx: "1", target: state, ctx }).state).toEqual({ ...state, tx: "2" });
  expect(kit.fork({ state: next.state }).state).toEqual({ ...next.state, tx: "0" });
});

it("canonicalizes raw metadata on every state response and rejects malformed frames", () => {
  const a = { ...item("a"), metadata: { z: "last", x: "middle", a: "first" } };
  const { state } = kit.init({ ctx, items: [a] });
  const unsorted = { ...state, items: [{ ...state.items[0]!, item: a }] };
  const frame = (text: string) => new TextDecoder().decode(run(wasm, new TextEncoder().encode(text)));
  for (const request of [
    { op: "init", ctx, items: [a] },
    { op: "fork", state: unsorted },
    { op: "apply", state: unsorted, baseTx: "0", ctx, edits: [{ op: "enqueue", item: { ...a, id: "b" } }] },
    { op: "transition", state, target: unsorted, baseTx: "0", ctx },
  ]) {
    const result = frame(JSON.stringify({ ...request, v: 1 }));
    expect(JSON.parse(result).ok).toBe(true);
    expect(result).toBe(canonical(JSON.parse(result)));
    expect(result).toContain('"metadata":{"a":"first","x":"middle","z":"last"}');
    if (request.op === "transition") expect(JSON.parse(result).value.diff.changedInputs).toEqual([]);
  }
  for (const text of ['{"op":"info","v":1,"v":1}', '{"op":"info","v":1,"kind":"primitive"}',
    '{"v":1,"op":"init","ctx":null}', '{"v":1,"op":"init","items":[-0]}']) {
    expect(JSON.parse(frame(text))).toMatchObject({ ok: false, code: "InvalidRequest" });
  }
  expect(kit.info()).toEqual({ kit: "mayotray.queue", abi: 1, schema: 1, hooks: [],
    capabilities: ["apply", "dispatch", "fork", "init", "metrics", "sla", "transition", "validate"] });
});

it("matches independent routing, SLA and percentile oracles at 500 cases and 20 agents", () => {
  expect(desk(kit)).toHaveLength(2);
});

it("freezes both completed clocks at the completion edit while live rows use revised terms", () => {
  const base = schedule([{ startMs: 0, endMs: 100 }], 0, 10, 20);
  const updated = { ...base.policies[0]!, firstResponseTargetMs: 1, resolutionTargetMs: 1 };
  const { state: completed } = commit(base, route(0), { op: "complete", itemId: "case", atMs: 5 });
  const old = kit.sla({ state: completed, itemId: "case", asOfMs: 5 });
  expect(old.firstResponse.breached).toBe(false);
  expect(old.resolution.breached).toBe(false);
  const { closedSla, ...legacyRow } = completed.items[0]!;
  expect(closedSla).toBeDefined();
  for (const state of [completed, { ...completed, items: [legacyRow] }]) {
    const revised = commit(state, { op: "upsertPolicy", policy: updated },
      { op: "upsertCalendar", calendar: { id: "active", intervals: [{ startMs: 0, endMs: 4 }] } },
      { op: "enqueue", item: { ...item("open"), slaPolicyId: "desk" } });
    const metrics = kit.metrics({ state: fromRows(toRows(revised.state)), asOfMs: 5 });
    expect(metrics.clocks[0]).toEqual(old);
    expect(metrics.clocks[1]?.resolution).toMatchObject({ breached: true, dueAtMs: 1 });
    expect(metrics.resolution).toMatchObject({ breached: 1, met: 1, attainmentBps: 5000 });
    if (state === completed) expect(revised.diff.changedInputs.map(c => c.element.named.key)).not.toContain("case");
  }
  const late = commit(base, route(0), { op: "upsertPolicy", policy: updated }, { op: "complete", itemId: "case", atMs: 5 },
    { op: "upsertPolicy", policy: base.policies[0]! }).state;
  expect(kit.sla({ state: late, itemId: "case", asOfMs: 5 }).resolution).toMatchObject({ breached: true, dueAtMs: 1 });
  refused(() => commit(base, route(0), { op: "upsertPolicy", policy: { ...updated, calendarId: "missing" } },
    { op: "complete", itemId: "case", atMs: 5 }), "InvalidPolicy");
});

it("moves assigned or paused work directly, with atomic capacity and skill checks", () => {
  const base = kit.init({ ctx, agents: [agent("a"), agent("b"), agent("c", 1, ["other"]), agent("d")],
    items: [item("x"), item("y"), item("z", 100)] }).state;
  const rr = { mode: "round_robin" } as const;
  const active = commit(base, route(0, rr), { op: "respond", itemId: "x", atMs: 2 }).state;
  const move = { op: "reassign", itemId: "x", atMs: 5 } as const;
  const before = canonical(active);
  refused(() => commit(active, { op: "complete", itemId: "y", atMs: 4 }, { ...move, agentId: "c" }), "InvalidAgent");
  refused(() => commit(active, { ...move, agentId: "b" }), "CapacityExceeded");
  refused(() => commit(active, { ...move, agentId: "a" }), "InvalidTransition");
  expect(canonical(active)).toBe(before);
  const { state: moved, diff } = kit.reassign({ state: active, baseTx: active.tx, ctx, itemId: "x", agentId: "d", atMs: 5 });
  expect(moved.items[0]).toMatchObject({ agentId: "d", status: "assigned", assignedAtMs: 0, firstResponseAtMs: 2, reassignedAtMs: 5 });
  expect(moved.cursor).toBe("b");
  expect(diff.changedInputs.map(c => c.element.named.key)).toEqual(["x"]);
  refused(() => kit.metrics({ state: moved, asOfMs: 4 }), "TimeRegression");
  expect(kit.metrics({ state: moved, asOfMs: 5 }).agents.map(r => r.activeLoad)).toEqual([0, 1, 0, 1]);
  const paused = commit(moved, { op: "pauseSla", itemId: "x", atMs: 6, reason: "customer" },
    { op: "upsertAgent", agent: { ...agent("d"), active: false } },
    { ...move, atMs: 7, agentId: "a" }).state;
  expect(paused.items[0]).toMatchObject({ status: "paused", agentId: "a", pauses: [{ startMs: 6 }] });
  expect(kit.metrics({ state: paused, asOfMs: 7 }).agents.map(r => r.activeLoad)).toEqual([0, 1, 0, 0]);
  expect(commit(paused, { op: "resumeSla", itemId: "x", atMs: 8 }).state.items[0]).toMatchObject({
    status: "assigned", agentId: "a", firstResponseAtMs: 2, assignedAtMs: 0, pauses: [{ startMs: 6, endMs: 8 }],
  });
});

it("resumes elapsed SLA across close gaps or restarts it without changing FIFO seniority", () => {
  const windows = [{ startMs: 0, endMs: 10 }, { startMs: 20, endMs: 100 }];
  const base = schedule(windows, 0, 8, 15);
  const completed = commit(base, route(0), { op: "respond", itemId: "case", atMs: 4 },
    { op: "pauseSla", itemId: "case", atMs: 7, reason: "hold" }, { op: "complete", itemId: "case", atMs: 15 }).state;
  const atMs = 25, itemId = "case";
  const reopen = { state: completed, ctx, baseTx: completed.tx, itemId, atMs };
  const { state: resume } = kit.reopen({ ...reopen, resetSla: false });
  const restart = kit.reopen(reopen).state;
  const query = (state: Snapshot, asOfMs: number) => kit.sla({ state, itemId, asOfMs });
  expect(resume.items[0]).toMatchObject({ status: "queued", openedAtMs: 25, item: { createdAtMs: 0 }, firstResponseAtMs: 4 });
  expect(resume.items[0]?.closedSla).toBeUndefined();
  expect(query(resume, 29).resolution).toEqual(oracle(windows, 0, 29,
    [{ startMs: 7, endMs: 15 }, { startMs: 15, endMs: 25 }], 15, tiers));
  expect(query(resume, 29).firstResponse).toEqual(query(completed, 15).firstResponse);
  expect(query(restart, 29).resolution).toMatchObject({ elapsedActiveMs: 4, dueAtMs: 40 });
  expect(kit.reopen({ ...reopen, resetSla: true }).state).toEqual(restart);
  refused(() => query(resume, 24), "TimeRegression");
  const twice = commit(resume, route(29), { op: "complete", itemId, atMs: 34 }, { op: "reopen", itemId, atMs: 37, resetSla: false }).state;
  expect(query(twice, 38).resolution).toMatchObject({ elapsedActiveMs: 17, dueAtMs: 33, breached: true });
  const cancelled = commit(base, { op: "cancel", itemId, atMs: 3 }, { op: "reopen", itemId, atMs: 6, resetSla: false }).state;
  expect(query(cancelled, 7).firstResponse).toMatchObject({ elapsedActiveMs: 4, dueAtMs: 21 });
});

it("distinguishes an exhausted horizon from a paused or reached due and reacts to calendar extension", () => {
  const base = schedule([{ startMs: 0, endMs: 30 }], 0, 5, 100);
  const paused = commit(base, route(0), { op: "pauseSla", itemId: "case", atMs: 10, reason: "hold" }).state;
  const query = (state: Snapshot) => kit.sla({ state, itemId: "case", asOfMs: 1000 });
  expect(query(paused).resolution).toMatchObject({ dueAtMs: null, horizonExhausted: false, elapsedActiveMs: 10 });
  expect(query(paused).firstResponse).toMatchObject({ dueAtMs: 5, horizonExhausted: false, breached: true });
  expect(query(base).resolution).toMatchObject({ dueAtMs: null, horizonExhausted: true, elapsedActiveMs: 30 });
  expect(query(schedule([], 0, 5, 100)).resolution).toMatchObject({ dueAtMs: null, horizonExhausted: true });
  const extended = commit(base, { op: "upsertCalendar", calendar: { id: "active", intervals: [{ startMs: 0, endMs: 100 }] } }).state;
  expect(query(extended).resolution).toMatchObject({ dueAtMs: 100, horizonExhausted: false, breached: true });
});

it("agrees with a boundary oracle on indexed clocks with random adjacent windows, gaps and pauses", () => {
  let seed = 41019;
  const next = (mod: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % mod;
  };
  for (let i = 0; i < 128; i++) {
    let cursor = -100;
    const windows = Array.from({ length: next(24) }, (): Interval => {
      const startMs = cursor + next(10);
      cursor = startMs + 1 + next(17);
      return { startMs, endMs: cursor };
    });
    const opening = -120 + next(100), stop = opening + 30 + next(250), target = 1 + next(300);
    let at = opening;
    const pauses: Interval[] = [];
    for (let n = 0; n < 4; n++) {
      const startMs = at + next(12), endMs = startMs + next(22);
      if (endMs > stop) break;
      pauses.push({ startMs, endMs });
      at = endMs;
    }
    const initial = schedule(windows, opening, target, target);
    const edits = pauses.flatMap(({ startMs, endMs }): Edit[] => [
      { op: "pauseSla", itemId: "case", atMs: startMs, reason: "hold" },
      { op: "resumeSla", itemId: "case", atMs: endMs },
    ]);
    const { state } = commit(initial, route(opening), ...edits);
    expect(kit.sla({ state, itemId: "case", asOfMs: stop }).resolution).toEqual(oracle(windows, opening, stop, pauses, target, tiers));
    const { state: paused } = commit(state, { op: "pauseSla", itemId: "case", atMs: stop, reason: "open" });
    const expected = oracle(windows, opening, stop, [...pauses, { startMs: stop, endMs: Math.max(stop, cursor) }], target, tiers);
    expected.horizonExhausted &&= windows.every(w => w.endMs <= stop);
    expect(kit.sla({ state: paused, itemId: "case", asOfMs: stop }).resolution).toEqual(expected);
  }
});

it("accepts 4096 items, 16384 windows and 8192 edits and refuses beyond each ceiling", () => {
  const items = Array.from({ length: 4096 }, (_, i) => item(`case-${i}`));
  const intervals = Array.from({ length: 16384 }, (_, i) => ({ startMs: i * 2, endMs: i * 2 + 1 }));
  const { state } = kit.init({ ctx, items, calendars: [{ id: "shift", intervals }] });
  expect(kit.metrics({ state, asOfMs: 0 }).depth).toBe(items.length);
  const edit = { op: "upsertAgent", agent: agent("desk") } as const;
  expect(commit(state, ...Array<Edit>(8192).fill(edit)).state.agents).toEqual([edit.agent]);
  expect(refused(() => commit(state, ...Array<Edit>(8193).fill(edit)), "LimitExceeded"))
    .toEqual({ reason: "edits", observed: 8193, limit: 8192 });
  expect(refused(() => kit.init({ ctx, calendars: [{ id: "one", intervals }, { id: "two", intervals: intervals.slice(0, 1) }] }), "LimitExceeded"))
    .toEqual({ reason: "intervals", observed: 16385, limit: 16384 });
});

it("reopens pinned history and re-executes the slice off-store", async () => {
  const result = await replay(loadQueueWasm(), new WebAssembly.Module(loadBrainWasm()));
  expect(JSON.parse(result).restored.grade).toBe("re-execute");
});
