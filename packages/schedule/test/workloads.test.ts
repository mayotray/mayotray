import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createSchedule, type Job, type Resource, type SchedulePlan, type Snapshot } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";
import { expect, it } from "vitest";

const wasm = new WebAssembly.Module(loadScheduleWasm());
const kit = createSchedule({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const minute = 60_000, hour = 60 * minute;
const opening = 1_800_000_000_000;
const shift = (day: number, start: number, end: number) => ({
  startMs: opening + (day * 24 + start) * hour, endMs: opening + (day * 24 + end) * hour,
});
const id = (index: number) => `j${String(index).padStart(3, "0")}`;

function service() {
  const resources: Resource[] = Array.from({ length: 6 }, (_, i) => ({
    id: `c${i}`, label: `Crew ${i}`, capacity: 1, skills: ["field", `zone${i % 3}`, ...(i === 4 ? ["fiber"] : [])],
    availability: [0, 1, 2].flatMap(day => [shift(day, 0, 4), shift(day, 5, 9)]),
    setupBufferMs: 5 * minute, costRateMinorPerHour: 4500 + i * 100,
  }));
  const jobs = Array.from({ length: 30 }, (_, i): Job => {
    const fiber = i % 6 === 4;
    const durationMs = (fiber ? 60 : 30 + i % 4 * 10) * minute;
    return {
      id: id(i), label: `Visit ${i}`, durationMs, setupMs: 10 * minute, priority: fiber ? 100 : i % 5,
      requiredSkills: ["field", fiber ? "fiber" : `zone${i % 3}`], requiredCapacity: 1,
      predecessors: i < 6 ? [] : [{ jobId: id(i - 6), lagMs: 5 * minute }],
      earliestStartMs: opening, dueMs: opening + (fiber ? 2 + 2 * Math.floor(i / 6) : 9) * hour,
      ...(i < 4 ? { pinned: { resourceId: `c${i}`, startMs: opening + hour, endMs: opening + hour + durationMs } } : {}),
    };
  });
  return { ctx, jobs, resources };
}

function factory() {
  const resources: Resource[] = Array.from({ length: 12 }, (_, i) => ({
    id: `m${i}`, label: `Machine ${i}`, capacity: 2 + i % 3, skills: ["tool", `die${i % 4}`],
    availability: [0, 1].flatMap(day => [shift(day, 0, 3), shift(day, 4, 9)]), setupBufferMs: (i % 4 + 1) * minute,
  }));
  const jobs = Array.from({ length: 120 }, (_, i): Job => ({
    id: id(i), label: `Operation ${i}`, durationMs: (31 + i % 8 * 4) * minute, setupMs: (i % 6) * minute,
    priority: i % 9, requiredSkills: ["tool", `die${i % 4}`], requiredCapacity: 1 + i % 2,
    predecessors: i < 40 ? [] : [{ jobId: id(i - 40), lagMs: 3 * minute }],
    splitAllowed: i % 3 !== 0, dueMs: opening + 7 * hour,
  }));
  return { ctx, jobs, resources };
}

function verify(state: Snapshot, plan: SchedulePlan) {
  const assignments = new Map(plan.assignments.map(a => [a.jobId, a]));
  assert.equal(assignments.size, state.jobs.length);
  assert.equal(plan.unscheduled.length, 0);
  let late = 0, peak = 0;
  for (const job of state.jobs) {
    const a = assignments.get(job.id)!;
    const r = state.resources.find(r => r.id === a.resourceId)!;
    assert.ok(job.requiredSkills.every(skill => r.skills.includes(skill)));
    assert.ok(a.setupStartMs >= (job.earliestStartMs ?? -Infinity));
    assert.equal(a.segments[0]!.startMs - a.setupStartMs, job.durationMs ? (job.setupMs ?? 0) + (r.setupBufferMs ?? 0) : 0);
    if (!job.splitAllowed || job.pinned) assert.equal(a.segments.length, 1);
    if (job.pinned) assert.deepEqual({ resourceId: r.id, ...a.segments[0] }, job.pinned);
    assert.equal(a.segments.reduce((n, s) => n + s.endMs - s.startMs, 0), job.durationMs);
    for (const edge of job.predecessors) {
      assert.ok(a.setupStartMs >= assignments.get(edge.jobId)!.segments.at(-1)!.endMs + edge.lagMs);
    }
    const end = a.segments.at(-1)!.endMs;
    assert.equal(a.latenessMs, Math.max(0, end - (job.dueMs ?? end)));
    late += a.latenessMs;
  }
  assert.equal(late, plan.totalLatenessMs);
  assert.equal(plan.makespanMs, Math.max(...plan.assignments.map(a => a.segments.at(-1)!.endMs)) -
    Math.min(...plan.assignments.map(a => a.setupStartMs)));
  for (const r of state.resources) {
    const changes = new Map<number, number>();
    const add = (t: number, n: number) => changes.set(t, (changes.get(t) ?? 0) + n);
    for (const job of state.jobs) {
      const a = assignments.get(job.id)!;
      if (a.resourceId !== r.id) continue;
      if (!job.durationMs) {
        assert.equal(a.segments.length, 1);
        assert.ok(r.availability.some(w => w.startMs <= a.setupStartMs && a.setupStartMs < w.endMs));
        continue;
      }
      for (const [k, segment] of a.segments.entries()) {
        const start = k === 0 ? a.setupStartMs : segment.startMs;
        assert.ok(segment.endMs > segment.startMs && (!k || a.segments[k - 1]!.endMs < start));
        assert.ok(r.availability.some(w => w.startMs <= start && w.endMs >= segment.endMs));
        add(start, job.requiredCapacity);
        add(segment.endMs, -job.requiredCapacity);
      }
    }
    let load = 0, previous = 0, used = 0n;
    for (const [time, delta] of [...changes].sort(([a], [b]) => a - b)) {
      used += BigInt(time - previous) * BigInt(load);
      load += delta;
      assert.ok(load >= 0 && load <= r.capacity, `${r.id} at ${time}: ${load} > ${r.capacity}`);
      peak = Math.max(peak, load);
      previous = time;
    }
    assert.equal(load, 0);
    const available = r.availability.reduce((n, w) => n + BigInt(w.endMs - w.startMs) * BigInt(r.capacity), 0n);
    assert.equal(plan.resourceUtilizationBps.find(u => u.resourceId === r.id)!.bps, Number(used * 10000n / available));
  }
  return peak;
}

function benchmark(request: object, expected: object) {
  const guest = new WebAssembly.Instance(wasm).exports as {
    memory: WebAssembly.Memory; __wasm_call_ctors(): void;
    blood_alloc(size: number, alignment: number): number; blood_free(ptr: number, size: number): void;
    mayotray_run(input: number, size: number, output: number, capacity: number): number;
  };
  guest.__wasm_call_ctors();
  const bytes = new TextEncoder().encode(canonical(request));
  const reply = new TextEncoder().encode(canonical({ ok: true, v: 1, value: expected }));
  const input = guest.blood_alloc(bytes.length, 16), output = guest.blood_alloc(reply.length, 16);
  new Uint8Array(guest.memory.buffer).set(bytes, input);
  const times: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const n = guest.mayotray_run(input, bytes.length, output, reply.length);
    const elapsed = performance.now() - start;
    if (i >= 5) times.push(elapsed);
    assert.equal(n, reply.length);
    assert.deepEqual(new Uint8Array(guest.memory.buffer, output, n), reply);
  }
  guest.blood_free(input, bytes.length);
  guest.blood_free(output, reply.length);
  const p50 = times.sort((a, b) => a - b)[12]!.toFixed(3);
  console.log(`schedule ${bytes.length} input bytes: p50 ${p50} ms, ${guest.memory.buffer.byteLength / 65536} pages`);
}

it("dispatches 30 visits to six crews with four appointments and verifies every two-hour cascade change", () => {
  const input = service();
  const { state } = kit.init(input);
  const plan = kit.solve({ state });
  expect(state.jobs.filter(j => j.pinned)).toHaveLength(4);
  expect(verify(state, plan)).toBe(1);
  const delay = { jobId: id(4), deltaMs: 2 * hour };
  const result = kit.whatIfDelay({ state, ...delay });
  const shifted = kit.init({ ...input, jobs: input.jobs.map(j => j.id === delay.jobId ?
    { ...j, earliestStartMs: opening + delay.deltaMs } : j) }).state;
  const after = kit.solve({ state: shifted });
  verify(shifted, after);
  const moves = after.assignments.flatMap((a, i) => {
    const b = plan.assignments[i]!;
    if (canonical(a) === canonical(b)) return [];
    return [{ jobId: a.jobId, beforeResource: b.resourceId, afterResource: a.resourceId,
      beforeStartMs: b.segments[0]!.startMs, afterStartMs: a.segments[0]!.startMs,
      beforeEndMs: b.segments.at(-1)!.endMs, afterEndMs: a.segments.at(-1)!.endMs,
      slipMs: a.segments[0]!.startMs - b.segments[0]!.startMs, newlyLate: !b.latenessMs && a.latenessMs > 0 }];
  });
  expect(result).toEqual({ blockedPins: [], movedJobs: moves, newlyUnscheduled: [], newlyScheduled: [], unaffectedCount: 30 - moves.length });
  expect(moves.find(m => m.jobId === id(4))?.slipMs).toBe(2 * hour);
  expect(moves.some(m => m.jobId !== id(4) && m.newlyLate)).toBe(true);
  expect(kit.solve({ state })).toEqual(plan);
  benchmark({ op: "solve", v: 1, state }, plan);
  const { blockedPins, ...wireResult } = result;
  expect(blockedPins).toEqual([]);
  benchmark({ op: "whatIfDelay", v: 1, state, ...delay }, wireResult);
});

it("levels 120 dependent operations across 12 multi-bay machines, independent of insertion order", () => {
  const input = factory();
  const { state } = kit.init(input);
  const plan = kit.solve({ state });
  expect(verify(state, plan)).toBeGreaterThan(2);
  expect(plan.resourceUtilizationBps.filter(r => r.bps > 0)).toHaveLength(12);
  expect(plan.assignments.some(a => a.segments.length > 1)).toBe(true);
  const reversed = kit.init({ ...input, jobs: input.jobs.reverse(), resources: input.resources.reverse() });
  expect(reversed.state).toEqual(state);
  expect(kit.solve(reversed)).toEqual(plan);
  benchmark({ op: "solve", v: 1, state }, plan);
});

it("levels 1,000 jobs on 60 resources without an overload at any millisecond", () => {
  const id = (i: number) => `j${String(i).padStart(4, "0")}`;
  const horizon = 1600;
  const resources: Resource[] = Array.from({ length: 60 }, (_, i) => ({
    id: `r${i}`, label: `Station ${i}`, capacity: 2 + i % 3, skills: [`team${i % 6}`, `station${i}`],
    setupBufferMs: i % 2,
    availability: Array.from({ length: horizon / 80 }, (_, shift) => ({
      startMs: shift * 80 + i % 5, endMs: shift * 80 + i % 5 + 52,
    })),
  }));
  const jobs = Array.from({ length: 1000 }, (_, i): Job => {
    const milestone = i >= 60 && i % 37 === 0;
    const splitAllowed = i % 3 !== 0;
    return {
      id: id(i), label: `Order ${i}`, durationMs: milestone ? 0 : 13 + i % (splitAllowed ? 49 : 31),
      requiredSkills: [i < 60 ? `station${i}` : `team${i % 6}`], requiredCapacity: milestone ? 0 : 1 + i % 2,
      earliestStartMs: i % 90, dueMs: 150 + i % 500, priority: i % 9,
      setupMs: milestone ? 0 : i % 4, splitAllowed, ...(splitAllowed && !milestone ? { minSegmentMs: 8 } : {}),
      predecessors: [
        ...(i >= 60 ? [{ jobId: id(i - 60), lagMs: i % 7 - 2 }] : []),
        ...(i >= 120 && i % 4 === 0 ? [{ jobId: id(i - 119), lagMs: 2 }] : []),
      ],
    };
  });
  const { state } = kit.init({ ctx, resources, jobs });
  const plan = kit.solve({ state });
  expect(verify(state, plan)).toBe(4);
  expect(plan.resourceUtilizationBps.filter(r => r.bps > 0)).toHaveLength(60);
  expect(plan.assignments.some(a => a.segments.length > 1)).toBe(true);
  const rows = new Map(resources.map(r => [r.id, {
    load: new Uint16Array(horizon),
    available: Uint16Array.from({ length: horizon }, (_, ms) =>
      r.availability.some(w => w.startMs <= ms && ms < w.endMs) ? r.capacity : 0),
  }]));
  const units = new Map(jobs.map(j => [j.id, j.requiredCapacity]));
  for (const a of plan.assignments) {
    const { load } = rows.get(a.resourceId)!;
    for (const [i, s] of a.segments.entries()) {
      const start = i === 0 ? a.setupStartMs : s.startMs;
      assert.ok(start >= 0 && s.endMs <= horizon);
      for (let ms = start; ms < s.endMs; ms++) load[ms]! += units.get(a.jobId)!;
    }
  }
  let overloads = 0;
  for (const { load, available } of rows.values()) {
    for (let ms = 0; ms < horizon; ms++) if (load[ms]! > available[ms]!) overloads++;
  }
  expect(overloads).toBe(0);
  console.log(`schedule 1000 jobs × 60 resources, ${jobs.reduce((n, j) => n + j.predecessors.length, 0)} edges: ` +
    `${horizon * resources.length} resource-ms checked, ${overloads} overloads`);
  benchmark({ op: "solve", v: 1, state }, plan);
}, 20_000);

it("matches a per-millisecond dispatch oracle on fragmented shifts with varying setup, demand and release", () => {
  let seed = 77;
  const draw = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  for (let trial = 0; trial < 64; trial++) {
    const resources = Array.from({ length: 3 }, (_, i) => ({
      id: `r${i}`, label: "Bay", capacity: draw(3) + 1, skills: [], setupBufferMs: draw(3),
      availability: Array.from({ length: 5 }, (_, k) => ({ startMs: k * 8, endMs: k * 8 + draw(8) + 1 })),
    }));
    const jobs = Array.from({ length: 12 }, (_, i) => ({
      id: id(i), label: "Order", requiredCapacity: draw(3) + 1, setupMs: draw(3), requiredSkills: [], predecessors: [],
      earliestStartMs: draw(17), durationMs: draw(9) + 1, priority: 12 - i, splitAllowed: draw(2) === 1,
    }));
    const { assignments } = kit.solve(kit.init({ ctx, jobs, resources }));
    const grid = resources.map(r => Array.from({ length: 40 }, (_, ms) =>
      r.availability.some(w => w.startMs <= ms && w.endMs > ms) ? r.capacity : 0));
    for (const job of jobs) {
      const options = resources.flatMap((r, index) => {
        const setup = job.setupMs + r.setupBufferMs;
        const free = (t: number) => grid[index]![t]! >= job.requiredCapacity;
        for (let start = job.earliestStartMs; start < 40; start++) {
          if (!Array.from({ length: setup + 1 }, (_, i) => start + i).every(free)) continue;
          const ticks = [];
          for (let t = start + setup; t < 40 && ticks.length < job.durationMs; t++) {
            if (free(t)) ticks.push(t);
            else if (!job.splitAllowed) break;
          }
          if (ticks.length === job.durationMs) return [{ index, start, setup, ticks }];
        }
        return [];
      });
      const best = options.sort((a, b) => a.ticks.at(-1)! - b.ticks.at(-1)!)[0];
      const actual = assignments.find(a => a.jobId === job.id);
      if (!best) {
        assert.equal(actual, undefined);
        continue;
      }
      assert.equal(actual!.resourceId, resources[best.index]!.id);
      assert.equal(actual!.setupStartMs, best.start);
      assert.deepEqual(actual!.segments.flatMap(s => Array.from({ length: s.endMs - s.startMs }, (_, i) => s.startMs + i)), best.ticks);
      for (const t of [...Array.from({ length: best.setup }, (_, i) => best.start + i), ...best.ticks]) {
        grid[best.index]![t]! -= job.requiredCapacity;
      }
    }
  }
});
