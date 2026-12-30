import { createQueue } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createQueue({ wasm: loadQueueWasm() });
const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: durableFixtures.queue.edits() });
const { tx } = state;
const fixture = (extra, run) => () => {
  const input = { source: { kind: "snapshot", snapshot: state }, skip: 0, limit: 32, ...extra };
  return [{ input, output: run(input) }];
};
const page = (rows, { skip, limit }) => {
  const items = rows.slice(skip, skip + limit);
  return { items, omitted: rows.length - items.length };
};
const report = ({ asOfMs }) => kit.metrics({ state, asOfMs });
function audit(state, input) {
  const { clocks } = kit.metrics({ state, asOfMs: input.asOfMs });
  const issues = clocks.filter(c => c.firstResponse.breached || c.resolution.breached);
  return { tx: state.tx, clean: issues.length === 0, ...page(issues, input) };
}
const time = { asOfMs: 12 };
const target = { ...time, itemId: "case" };
const route = { atMs: 2, policy: { mode: "round_robin" } };

export const fixtures = {
  "mayotray.queue.inspect": fixture(time, input => {
    const { depth, agents } = report(input);
    return { tx, depth, ...page(agents, input) };
  }),
  "mayotray.queue.audit": fixture(time, input => audit(state, input)),
  "mayotray.queue.trace": fixture(target, input => ({ tx, ...page(state.items.filter(r => r.item.id === input.itemId), input),
    clocks: report(input).clocks.filter(c => c.itemId === input.itemId) })),
  "mayotray.queue.impact": fixture({ ...time, policyId: "p" }, input => {
    const ids = new Set(state.items.filter(r => r.item.slaPolicyId === input.policyId).map(r => r.item.id));
    return { tx, ...page(report(input).clocks.filter(c => ids.has(c.itemId)), input) };
  }),
  "mayotray.queue.preview": fixture({ ...time, edits: [{ op: "dispatch", ...route }, { op: "respond", itemId: "case", atMs: 3 }] },
    input => {
      const next = kit.apply({ state, ctx: state.ctx, baseTx: tx, edits: input.edits });
      return { tx: next.state.tx, diff: next.diff, audit: audit(next.state, input) };
    }),
  "mayotray.queue.dispatch": fixture(route, input => {
    const { assignments, cursor, unassigned } = kit.dispatch({ state, ...route });
    return { tx, cursor, ...page([...assignments, ...unassigned], input) };
  }),
  "mayotray.queue.metrics": fixture(time, input => {
    const { agents, byPriority, bySkill, clocks, ...totals } = report(input);
    return { tx, ...totals, ...page([...agents, ...byPriority, ...bySkill, ...clocks], input) };
  }),
  "mayotray.queue.sla": fixture(target, input => ({ tx, ...page([kit.sla({ state, ...target })], input) })),
};
