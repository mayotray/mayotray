import assert from "node:assert/strict";
import type { Agent, Clock, Edit, Interval, Item, QueueClient, SlaPolicy } from "@mayotray/queue";

const ctx = { clockMs: "0", timeZone: "UTC", tzVersion: "2026e", seed: "1" };
const policy: SlaPolicy = { id: "desk", calendarId: "light", firstResponseTargetMs: 137, resolutionTargetMs: 311,
  escalationThresholdsBps: [5000, 8000, 10000] };
const intervals = Array.from({ length: 12 }, (_, i) => ({ startMs: 95 * i + i % 7, endMs: 95 * i + 49 + i % 11 }));
const caseId = (i: number) => `case-${String(i).padStart(3, "0")}`;
const agents: Agent[] = Array.from({ length: 20 }, (_, i) => ({
  id: `a${String(i).padStart(2, "0")}`, skills: ["desk", `team-${i % 4}`], maxConcurrent: 25, active: true,
}));
const items: Item[] = Array.from({ length: 500 }, (_, i) => ({
  id: caseId(i), createdAtMs: i * 37 % 196, priority: i % 9 - 4, requiredSkills: ["desk", `team-${i % 4}`],
  slaPolicyId: "desk", tags: ["support"], metadata: { source: "form", area: String(i % 4) },
}));

export function oracle(windows: readonly Interval[], opened: number, stop: number, pauses: readonly Interval[],
  target: number, thresholds: readonly number[]): Clock {
  const points = new Set([opened, stop]);
  for (const { startMs, endMs } of [...windows, ...pauses]) {
    points.add(startMs);
    points.add(endMs);
  }
  const boundaries = [...points].sort((a, b) => a - b);
  let elapsedActiveMs = 0, running = 0, dueAtMs: number | null = null;
  for (let i = 1; i < boundaries.length; i++) {
    const left = boundaries[i - 1]!, right = boundaries[i]!;
    const covers = (w: Interval) => w.startMs <= left && right <= w.endMs;
    if (left < opened || !windows.some(covers) || pauses.some(covers)) continue;
    running += right - left;
    if (right <= stop) elapsedActiveMs += right - left;
    if (dueAtMs === null && running >= target) dueAtMs = right - (running - target);
  }
  const escalationBps = thresholds.filter(n => BigInt(elapsedActiveMs) * 10000n >= BigInt(target) * BigInt(n)).at(-1) ?? null;
  return { elapsedActiveMs, remainingActiveMs: Math.max(0, target - elapsedActiveMs), dueAtMs,
    escalationBps, breached: elapsedActiveMs >= target, horizonExhausted: dueAtMs === null };
}

export function desk(kit: QueueClient) {
  const initial = kit.init({ ctx, agents, items, policies: [policy], calendars: [{ id: "light", intervals }] });
  const dispatch = { atMs: 211, policy: { mode: "least_loaded" } } as const;
  const plan = kit.dispatch({ ...initial, ...dispatch });
  const loads = agents.map(a => ({ ...a, load: 0 }));
  const expected = [...items].sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1)).map(item => {
    const matching = loads.filter(a => item.requiredSkills.every(skill => a.skills.includes(skill)) && a.load < a.maxConcurrent);
    const next = matching.sort((a, b) => a.load - b.load)[0]!;
    next.load++;
    return { itemId: item.id, agentId: next.id };
  });
  assert.deepEqual(plan, { assignments: expected, unassigned: [], cursor: null });
  const edits: Edit[] = [{ op: "dispatch", ...dispatch }];
  const pauses = [{ startMs: 226, endMs: 311 }, { startMs: 437, endMs: 592 }];
  for (let i = 0; i < items.length; i += 2) edits.push({ op: "respond", itemId: caseId(i), atMs: 219 });
  for (const [j, p] of pauses.entries()) {
    for (let i = 0; i < items.length; i += j + 2) edits.push({ op: "pauseSla", itemId: caseId(i), atMs: p.startMs, reason: "customer" });
    for (let i = 0; i < items.length; i += j + 2) edits.push({ op: "resumeSla", itemId: caseId(i), atMs: p.endMs });
  }
  for (let i = 0; i < items.length; i += 3) edits.push({ op: "complete", itemId: caseId(i), atMs: 708 });
  const { state } = kit.apply({ ...initial, ctx, baseTx: "0", edits });
  const asOfMs = 799;
  const metrics = kit.metrics({ state, asOfMs });
  const clocks = items.map(({ id, createdAtMs }, i) => {
    const end = i % 3 ? asOfMs : 708;
    const first = i % 2 ? end : 219;
    const gaps = pauses.filter((_, j) => i % (j + 2) === 0);
    return {
      itemId: id,
      firstResponse: oracle(intervals, createdAtMs, first, gaps.filter(p => p.startMs < first),
        policy.firstResponseTargetMs, policy.escalationThresholdsBps),
      resolution: oracle(intervals, createdAtMs, end, gaps, policy.resolutionTargetMs, policy.escalationThresholdsBps),
    };
  });
  assert.deepEqual(metrics.clocks, clocks);
  const nearest = (values: number[]) => {
    values.sort((a, b) => a - b);
    return { count: values.length, p50: values[Math.ceil(values.length / 2) - 1], p95: values[Math.ceil(values.length * 95 / 100) - 1] };
  };
  assert.deepEqual(metrics.waitMs, nearest(items.map(item =>
    oracle(intervals, item.createdAtMs, dispatch.atMs, [], 1, []).elapsedActiveMs)));
  assert.deepEqual(metrics.resolutionMs, nearest(clocks.filter((_, i) => i % 3 === 0).map(s => s.resolution.elapsedActiveMs)));
  for (const a of agents) {
    const activeLoad = expected.filter(r => r.agentId === a.id && Number(r.itemId.slice(5)) % 3).length;
    assert.deepEqual(metrics.agents.find(r => r.agentId === a.id), { agentId: a.id, activeLoad, utilizationBps: activeLoad * 400 });
  }
  return [
    { request: { op: "dispatch", ...initial, ...dispatch }, value: plan },
    { request: { op: "metrics", state, asOfMs }, value: metrics },
  ];
}

export function scaledDesk(kit: QueueClient) {
  const day = 86_400_000;
  const hour = 3_600_000;
  const asOfMs = 340 * day;
  const end = 330 * day;
  const atMs = 310 * day;
  const intervals = Array.from({ length: 365 }, (_, i) => ({
    startMs: i * day + 6 * hour + i * 37, endMs: i * day + 16 * hour - i * 17,
  }));
  const agents: Agent[] = Array.from({ length: 50 }, (_, i) => ({
    id: `a${String(i).padStart(2, "0")}`, skills: [`team-${i % 5}`], maxConcurrent: 50, active: true,
  }));
  const items: Item[] = Array.from({ length: 2500 }, (_, i) => ({
    id: `case-${String(i).padStart(4, "0")}`, createdAtMs: i * 29_377_317 % atMs,
    priority: i % 13 - 6, requiredSkills: [`team-${i % 5}`], slaPolicyId: "desk",
  }));
  const slaPolicy = { ...policy, firstResponseTargetMs: 20 * hour, resolutionTargetMs: 160 * hour };
  const initial = kit.init({ ctx, agents, items, policies: [slaPolicy], calendars: [{ id: "light", intervals }] });
  const dispatch = { atMs, policy: { mode: "priority_with_aging", agingStepMs: day, agingBoost: 2 } } as const;
  const elapsed = (from: number, to: number) => intervals.reduce((n, w) =>
    n + Math.max(0, Math.min(to, w.endMs) - Math.max(from, w.startMs)), 0);
  const ranked = items.map(item => ({ item, score: item.priority + 2 * Math.floor(elapsed(item.createdAtMs, atMs) / day) }));
  ranked.sort((a, b) => b.score - a.score || a.item.createdAtMs - b.item.createdAtMs || a.item.id.localeCompare(b.item.id));
  const capacity = new Map(agents.map(a => [a.id, a.maxConcurrent]));
  const assignments = ranked.map(({ item }) => {
    const a = agents.find(a => capacity.get(a.id)! > 0 && a.skills[0] === item.requiredSkills[0])!;
    capacity.set(a.id, capacity.get(a.id)! - 1);
    return { itemId: item.id, agentId: a.id };
  });
  const plan = kit.dispatch({ ...initial, ...dispatch });
  assert.deepEqual(plan, { assignments, cursor: null, unassigned: [] });
  const edits: Edit[] = [{ op: "dispatch", ...dispatch }, ...items.filter((_, i) => i % 5 === 0)
    .map(({ id }): Edit => ({ op: "complete", itemId: id, atMs: end }))];
  const { state } = kit.apply({ ...initial, ctx, baseTx: "0", edits });
  const metrics = kit.metrics({ state, asOfMs });
  const clock = (from: number, to: number, target: number): Clock => {
    const elapsedActiveMs = elapsed(from, to);
    let dueAtMs = null, remaining = target;
    for (const { startMs, endMs } of intervals) {
      const start = Math.max(from, startMs);
      if (start >= endMs) continue;
      if (endMs - start >= remaining) {
        dueAtMs = start + remaining;
        break;
      }
      remaining -= endMs - start;
    }
    const escalationBps = slaPolicy.escalationThresholdsBps.filter(t =>
      BigInt(elapsedActiveMs) * 10000n >= BigInt(target) * BigInt(t)).at(-1) ?? null;
    return { elapsedActiveMs, remainingActiveMs: Math.max(0, target - elapsedActiveMs), dueAtMs,
      escalationBps, breached: elapsedActiveMs >= target, horizonExhausted: dueAtMs === null };
  };
  assert.deepEqual(metrics.clocks, items.map(({ id, createdAtMs }, i) => ({
    itemId: id,
    firstResponse: clock(createdAtMs, i % 5 === 0 ? end : asOfMs, slaPolicy.firstResponseTargetMs),
    resolution: clock(createdAtMs, i % 5 === 0 ? end : asOfMs, slaPolicy.resolutionTargetMs),
  })));
  assert.equal(metrics.depth, 0);
  assert.equal(metrics.resolutionMs.count, 500);
  assert.equal(metrics.agents.reduce((n, a) => n + a.activeLoad, 0), 2000);
  return [
    { request: { op: "dispatch", ...initial, ...dispatch }, value: plan },
    { request: { op: "metrics", state, asOfMs }, value: metrics },
  ];
}
