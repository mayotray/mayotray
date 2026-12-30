import * as verbs from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "10", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = verbs.createCommitments({ wasm: loadCommitmentsWasm() });
const key = { agreementId: "po" };
const query = { claimId: "bill" };
const arrival = { ...key, lines: [{ lineId: "a", qty: "1" }] };
const hold = { ...key, ...query, legId: "a", tag: "retention", amountMinor: "5" };
const invoice = { ...key, id: "next", lines: [{ lineId: "a", qty: "1", amountMinor: "20" }] };
const memo = { ...key, id: "credit", credits: "bill", lines: [{ lineId: "a", qty: "0", amountMinor: "10" }] };
const { state } = kit.apply({ ...kit.init({ ctx }), baseTx: "0", ctx, edits: [
  ...durableFixtures.commitments.edits(), ...verbs.receive({ ...key, lines: [{ lineId: "a", qty: "5" }] }),
  ...verbs.inspectAccept({ ...key, id: "r", lines: [{ lineId: "a", qty: "4" }] }),
  ...verbs.bill({ ...key, id: "bill", lines: [{ lineId: "a", qty: "4", amountMinor: "90" }] }),
  ...verbs.placeHold(hold),
] });
const edits = verbs.creditMemo(memo);
const fixture = (params, read) => () => [{
  input: { source: { kind: "snapshot", snapshot: state }, limit: 8, skip: 0, ...params },
  output: read({ state, ...params }),
}];
const page = rows => ({ rows, total: rows.length, omitted: 0 });
const audit = state => {
  const { legs } = kit.standing({ state, ...query });
  const gaps = legs.filter(leg => !Object.values(leg.compliance).every(Boolean));
  return { clean: gaps.length === 0, ...page(gaps) };
};

export const fixtures = {
  "mayotray.commitments.inspect": fixture({}, input => ({ tx: state.tx, eventCount: state.events.length,
    ...page(kit.exposure(input)) })),
  "mayotray.commitments.audit": fixture(query, () => audit(state)),
  "mayotray.commitments.trace": fixture(key, ({ agreementId }) => page(state.events.filter(e => e.edit.agreementId === agreementId))),
  "mayotray.commitments.impact": fixture(key, input => page(kit.positions(input).lines)),
  "mayotray.commitments.preview": fixture({ ctx, edits, ...query }, () => {
    const { state: next, diff } = kit.preview({ state, baseTx: state.tx, ctx, edits });
    return { tx: next.tx, diff, audit: audit(next) };
  }),
  "mayotray.commitments.positions": fixture(key, input => {
    const { lines, ...summary } = kit.positions(input);
    return { ...summary, ...page(lines) };
  }),
  "mayotray.commitments.standing": fixture(query, input => {
    const { legs, ...summary } = kit.standing(input);
    return { ...summary, ...page(legs) };
  }),
  "mayotray.commitments.exposure": fixture({}, input => page(kit.exposure(input))),
  "mayotray.commitments.toLedgerMovements": fixture({ eventIndex: 4 }, input => page(kit.toLedgerMovements(input))),
};

for (const [name, input] of Object.entries({
  receive: arrival, inspectAccept: { ...arrival, id: "r2" }, inspectReject: arrival,
  returnGoods: { ...arrival, id: "send", reverses: "r" }, invoice, bill: invoice, creditMemo: memo,
  placeHold: hold, releaseHold: hold,
})) {
  fixtures[`mayotray.commitments.${name}`] = fixture(input, () => {
    const expansion = verbs[name](input);
    kit.preview({ state, baseTx: state.tx, ctx, edits: expansion });
    return page(expansion);
  });
}
