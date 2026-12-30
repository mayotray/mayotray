import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const rules = [{ id: "receipt", kind: "tolerance_1_to_1", maxDateWindowMs: "1", maxVarianceMinor: "1", varianceKind: "fee" }];
const period = { statementStartMinor: "100", statementEndMinor: "399", cutoffMs: "1" };
const common = { currency: "USD", dateMs: "1" };
const page = (state, rows, { limit, skip }) => {
  const slice = rows.slice(skip, skip + limit);
  return { tx: state.tx, rows: slice, total: rows.length, omitted: rows.length - slice.length };
};
const audit = (state, input) => {
  const open = state.items.filter(row => row.openAmountMinor !== "0");
  return { ...page(state, open, input), clean: !open.length };
};
function fixture(fields, project, before = false) {
  return () => {
    const kit = createReconcile({ wasm: loadReconcileWasm() });
    const start = kit.addItems({ ...kit.init({ ctx }), ctx, baseTx: "0", items: [
      { ...common, id: "payment", side: "left", amountMinor: "299", metadata: { channel: "wire" } },
      { ...common, id: "invoice", side: "right", amountMinor: "300" },
      { ...common, id: "outstanding", side: "right", amountMinor: "-100" },
    ] }).state;
    const state = before ? start : kit.autoMatch({ state: start, ctx, baseTx: start.tx, rules }).state;
    kit.validate({ state });
    const input = { source: { kind: "snapshot", snapshot: state }, limit: 8, skip: 0, ...fields };
    return [{ input, output: project(kit, state, input) }];
  };
}

export const fixtures = {
  "mayotray.reconcile.inspect": fixture({}, (_, state, input) => page(state, state.items, input)),
  "mayotray.reconcile.audit": fixture({}, (_, state, input) => audit(state, input)),
  "mayotray.reconcile.trace": fixture({ itemId: "payment" }, (_, state, input) =>
    page(state, state.events.filter(event => event.group.leftAllocations.some(a => a.itemId === input.itemId)), input)),
  "mayotray.reconcile.impact": fixture({ itemId: "payment" }, (_, state, input) => {
    const { group } = state.events[0];
    const keys = new Set([...group.leftAllocations, ...group.rightAllocations].map(a => a.itemId));
    return page(state, state.items.filter(row => keys.has(row.item.id)), input);
  }),
  "mayotray.reconcile.preview": fixture({ ctx, edits: [{ op: "closePeriod", period }] }, (kit, state, input) => {
    const next = kit.apply({ state, baseTx: state.tx, ctx, edits: input.edits });
    return { diff: next.diff, audit: audit(next.state, input) };
  }),
  "mayotray.reconcile.proposeMatches": fixture({ rules }, (kit, state, input) => {
    const result = kit.proposeMatches({ state, rules });
    return page(state, [...result.proposals, ...result.exceptions], input);
  }, true),
  "mayotray.reconcile.certificate": fixture({ period }, (kit, state, input) => {
    const certificate = kit.certificate({ state, period });
    const inTransit = page(state, certificate.inTransit, input);
    const exceptions = page(state, certificate.exceptions, input);
    return { tx: state.tx, certificate: { ...certificate, inTransit: inTransit.rows, exceptions: exceptions.rows },
      inTransitTotal: inTransit.total, exceptionTotal: exceptions.total };
  }),
  "mayotray.reconcile.toLedgerPostings": fixture({}, (kit, state, input) => page(state, kit.toLedgerPostings({ state }), input)),
};
