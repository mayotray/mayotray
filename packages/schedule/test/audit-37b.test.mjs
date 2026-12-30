import { expect, it } from "vitest";
import { createSchedule } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";

const kit = createSchedule({ wasm: loadScheduleWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

it.each([[[5, 4, 4]], [[5, 5, 4, 4]]])("rebalances preceding split visits before accepting a short tail: %j", widths => {
  const availability = widths.map((width, i) => ({ startMs: i * 10, endMs: i * 10 + width }));
  const input = kit.init({ ctx, resources: [{ id: "r", label: "Unit", capacity: 1, skills: [], availability }],
    jobs: [{ id: "j", label: "Job", durationMs: widths.length * 4, priority: 1, requiredCapacity: 1,
      requiredSkills: [], predecessors: [], splitAllowed: true, minSegmentMs: 4 }] });
  expect(kit.solve(input).assignments[0].segments)
    .toEqual(availability.map(({ startMs }) => ({ startMs, endMs: startMs + 4 })));
});
