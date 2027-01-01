import { describe, expect, it } from "vitest";
import { bill, createCommitments, creditMemo, inspectAccept, inspectReject, invoice, receive, returnGoods,
  type Edit, type Line, type Qty, type Snapshot } from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import { commit, ctx, key, line, offer } from "./purchase.js";

const kit = createCommitments({ wasm: loadCommitmentsWasm() });
const empty = kit.init({ ctx }).state;
const change = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, baseTx: state.tx, ctx, edits }).state;
const item = (n: number, p: number, lineId = "a", direction: Line["direction"] = "inbound"): Line =>
  ({ ...line, lineId, direction, qtyOffered: String(n), unitPriceMinor: String(p) });
const start = (...lines: Line[]) => change(empty, { ...offer, lines }, commit);
const work = () => start(item(100000, 1, "a", "outbound"));
const qty = (n: number, lineId = "a"): Qty => ({ lineId, qty: String(n) });
const charge = (n: number, value: number, lineId = "a") => ({ ...qty(n, lineId), amountMinor: String(value) });
const accept = (n: number, id = "r", lineId = "a") => inspectAccept({ ...key, id, lines: [qty(n, lineId)] })[0];
const release = (n: number, lineId = "a"): Edit => ({ ...key, action: "release", lines: [qty(n, lineId)] });
const claim = (n: number, value: number, id = "bill") => invoice({ ...key, id, lines: [charge(n, value)] })[0];
const credit = (n: number, value: number, credits = "bill") =>
  creditMemo({ ...key, id: "adjust", credits, lines: [charge(n, value)] })[0];
const positions = (state: Snapshot) => kit.positions({ state, ...key });
const balance = (state: Snapshot) => positions(state).lines[0]!;
const standing = (state: Snapshot, claimId = "bill") => kit.standing({ state, claimId });
const refuse = (state: Snapshot, edit: Edit, code: string) =>
  expect(() => change(state, edit)).toThrowError(expect.objectContaining({ code }));

describe("offers, call-offs and changes", () => {
  it("accepts named quantities without binding unrelated lines", () => {
    const lines = [item(10, 500, "x", "outbound"), item(4, 900, "y", "outbound"), item(1, 20000, "z", "outbound")];
    const state = change(empty, { ...offer, lines }, { ...commit, lines: [qty(6, "x"), qty(1, "z")] });
    expect(positions(state).lines.map(l => [l.committed, l.onOffer])).toEqual([["6", "4"], ["0", "4"], ["1", "0"]]);
    refuse(state, { ...commit, lines: [qty(5, "x")] }, "ExceedsOffer");
  });

  it("draws against a standing quantity offer in two tranches", () => {
    const state = change(empty, { ...offer, lines: [item(100000, 3)] },
      { ...commit, lines: [qty(20000)] }, accept(20000), { ...commit, lines: [qty(30000)] }, accept(12000, "r2"));
    expect(balance(state)).toMatchObject({ onOffer: "50000", backlog: "18000" });
  });

  it("caps multi-line promises, including reinstatement after reuse of released capacity", () => {
    const state = change(empty, { ...offer, lines: [item(600, 1), item(600, 1, "b")], valueCeilingMinor: "1000" },
      { ...commit, lines: [qty(600)] });
    refuse(state, { ...commit, lines: [qty(600, "b")] }, "ExceedsCeiling");
    const full = change(state, { ...commit, lines: [qty(400, "b")] });
    refuse(full, { ...offer, valueCeilingMinor: "900", lines: [] }, "BelowCommitted");
    const reused = change(full, release(100), { ...commit, lines: [qty(100, "b")] });
    refuse(reused, release(-1), "ExceedsCeiling");
    expect(positions(change(reused, release(100, "b"), release(-100))).committedMinor).toBe("1000");
  });

  it("distinguishes a pending increase, its execution, and a deductive change", () => {
    const state = change(start(item(10000000, 1)), { ...offer, lines: [item(10500000, 1)] });
    expect(balance(state).onOffer).toBe("500000");
    expect(positions(change(state, commit, release(200000))).committedMinor).toBe("10300000");
  });

  it("cannot cut below performance, reprice a bound line, or change counterparties", () => {
    const state = change(start(item(100, 1000)), accept(60), claim(40, 40000));
    refuse(state, release(70), "ExceedsOpen");
    refuse(state, { ...offer, lines: [item(100, 1200)] }, "TermsImmutable");
    refuse(state, { ...offer, lines: [item(99, 1000)] }, "BelowCommitted");
    for (const terms of [{ itemRef: "other" }, { unit: "box" }, { direction: "outbound" as const }]) {
      refuse(state, { ...offer, lines: [{ ...item(100, 1000), ...terms }] }, "TermsImmutable");
    }
    refuse(state, { ...offer, currency: "EUR" }, "TermsImmutable");
    refuse(state, { ...offer, counterpartyId: "another" }, "TermsImmutable");
    const revised = change(empty, offer, { ...offer, lines: [item(100, 1200)] }, commit);
    expect(positions(revised).committedMinor).toBe("120000");
  });

  it("locks line terms at the first tender, acceptance or bill without a commitment", () => {
    const tender = receive({ ...key, lines: [qty(5)] })[0];
    for (const evidence of [tender, accept(5), claim(5, 0), claim(0, 100), claim(5, 100)]) {
      const state = change(empty, offer, evidence);
      expect(balance(state).committed).toBe("0");
      for (const terms of [{ unitPriceMinor: "30" }, { direction: "outbound" as const }, { itemRef: "other" }, { unit: "box" }]) {
        refuse(state, { ...offer, lines: [{ ...line, ...terms }] }, "TermsImmutable");
      }
      expect(balance(change(state, { ...offer, lines: [item(120, 20)] })).offered).toBe("120");
    }
    expect(() => change(empty, offer, accept(5), claim(5, 100), { ...offer, lines: [item(100, 30)] }))
      .toThrowError(expect.objectContaining({ code: "TermsImmutable", details: { editIndex: 3 } }));
  });

  it("does not lock other lines or mistake an unlined charge for line evidence", () => {
    const state = change(empty, { ...offer, lines: [line, item(1, 5, "b")] }, claim(5, 100),
      ...bill({ ...key, id: "fee", lines: [{ legId: "b", direction: "inbound", qty: "0", amountMinor: "10" }] }));
    const revised = change(state, { ...offer, lines: [item(1, 6, "b", "outbound")] });
    expect(positions(revised).lines[1]?.line).toMatchObject({ direction: "outbound", unitPriceMinor: "6" });
    expect(standing(revised, "fee").legs[0]?.direction).toBe("inbound");
  });

  it("keeps accepted and billed values creditable and locks the line even after complete reversal", () => {
    const billed = change(empty, offer, accept(5), claim(5, 100));
    const reverse = { ...offer, lines: [item(100, 20, "a", "outbound")] };
    refuse(billed, reverse, "TermsImmutable");
    expect(balance(billed)).toMatchObject({ accrued: "0", varianceMinor: "0", compliance: { price: true } });
    expect(kit.toLedgerMovements({ state: billed, eventIndex: 2 })).toMatchObject([{ direction: "inbound", valueMinor: "100" }]);
    expect(standing(change(billed, credit(0, 10))).remainingMinor).toBe("90");
    const credited = change(empty, offer, claim(5, 100), credit(5, 100));
    const returned = change(empty, offer, accept(5), ...returnGoods({ ...key, id: "return", reverses: "r", lines: [qty(5)] }));
    for (const state of [credited, returned]) {
      expect(balance(state)).toMatchObject({ claimedQty: "0", claimedMinor: "0", tendered: "0", fulfilled: "0" });
      refuse(state, reverse, "TermsImmutable");
      refuse(state, { ...offer, lines: [item(100, 30)] }, "TermsImmutable");
    }
  });

  it("reads prior v1 repricing without permitting further term changes or ignoring commitment locks", () => {
    const repriced = { clockMs: ctx.clockMs, edit: { ...offer, lines: [item(100, 30)] } };
    const state = change(empty, offer, accept(5));
    const prior = { ...state, events: [...state.events, repriced] };
    expect(balance(prior).line.unitPriceMinor).toBe("30");
    expect(kit.toLedgerMovements({ state: prior, eventIndex: 1 }).at(-1)?.valueMinor).toBe("100");
    refuse(prior, { ...offer, lines: [item(100, 40)] }, "TermsImmutable");
    const committed = change(empty, offer, commit);
    expect(() => kit.validate({ state: { ...committed, events: [...committed.events, repriced] } })).toThrow("TermsImmutable");
  });
});

describe("performance and materialized claims", () => {
  it("reconciles cumulative progress, previous certificates and the balance including retainage", () => {
    const state = change(work(), { ...offer, lines: [item(105000, 1, "a", "outbound")] }, commit,
      accept(20000), claim(18000, 18000), accept(25000, "r2"));
    const earned = balance(state);
    const current = Number(earned.fulfilled) * 0.9 - Number(earned.claimedMinor);
    expect(current).toBe(22500);
    const net = balance(change(state, claim(current, current, "second")));
    expect(net).toMatchObject({ claimedMinor: "40500", unclaimedPerformance: "4500" });
    expect(Number(net.backlog) + Number(net.unclaimedPerformance)).toBe(64500);
  });

  it("releases net retainage without new work or an under-claim warning", () => {
    const state = change(work(), accept(40000), claim(36000, 36000), accept(20000, "r2"), claim(18000, 18000, "second"));
    expect(balance(state)).toMatchObject({ fulfilled: "60000", unclaimedPerformance: "6000" });
    expect(Object.values(standing(state).compliance).every(Boolean)).toBe(true);
    expect(balance(change(state, claim(6000, 6000, "release")))).toMatchObject({
      fulfilled: "60000", claimedMinor: "60000", unclaimedPerformance: "0",
    });
  });

  it("distinguishes submitted, certified, and withdrawn work", () => {
    const state = change(work(), ...receive({ ...key, lines: [qty(45000)] }), accept(40000));
    expect(balance(state)).toMatchObject({ inInspection: "5000", awaiting: "55000", backlog: "60000" });
    expect(balance(change(state, ...inspectReject({ ...key, lines: [qty(5000)] })))).toMatchObject({
      inInspection: "0", awaiting: "60000",
    });
    refuse(state, release(55001), "ExceedsOpen");
    refuse(state, inspectReject({ ...key, lines: [qty(5001)] })[0], "ExceedsPending");
  });

  it("nets a quantity-free deposit against later performance and a final invoice", () => {
    const state = change(start(item(2, 1000000)), claim(0, 600000));
    expect(balance(state)).toMatchObject({ varianceMinor: "600000", accrued: "-600000", advance: "600000", unclaimedPerformance: "0" });
    expect(balance(change(state, accept(2), claim(2, 1400000, "final")))).toMatchObject({
      accrued: "0", varianceMinor: "0", unclaimedPerformance: "0", closed: true,
    });
  });

  it.each([[50, 4000, 30000], [10, 100, 6]])("accepts a non-divisible allowance on %i units", (n, p, concession) => {
    const state = change(start(item(n, p)), accept(n), claim(n, n * p), credit(0, concession));
    expect(balance(state)).toMatchObject({ backlog: "0", unclaimedPerformance: "0", varianceMinor: String(-concession) });
  });

  it.each([[3, 12000, 36000, 0], [2, 100, 160, 40]])("returns %i units for an independent credit", (n, p, value, variance) => {
    const state = change(start(item(10, p)), accept(10), claim(10, 10 * p),
      ...returnGoods({ ...key, id: "return", reverses: "r", lines: [qty(n)] }), release(n));
    expect(balance(state).unclaimedPerformance).toBe(String(-n));
    expect(balance(change(state, credit(n, value)))).toMatchObject({
      backlog: "0", unclaimedPerformance: "0", varianceMinor: String(variance),
    });
  });

  it("reopens and replaces returned units without touching the original claim", () => {
    const state = change(start(item(10, 12000)), accept(10), claim(10, 120000),
      ...returnGoods({ ...key, id: "return", reverses: "r", lines: [qty(3)] }));
    expect(balance(state)).toMatchObject({ backlog: "3", unclaimedPerformance: "-3" });
    const replaced = change(state, accept(3, "new"));
    expect(positions(replaced).closed).toBe(true);
    refuse(replaced, returnGoods({ ...key, id: "more", reverses: "r", lines: [qty(8)] })[0], "ExceedsReferenced");
  });

  it("records the bill even while all performance is pending inspection", () => {
    const state = change(start(item(100, 5000)), ...receive({ ...key, lines: [qty(100)] }), claim(100, 500000));
    expect(balance(state)).toMatchObject({ awaiting: "0", inInspection: "100", backlog: "100",
      unclaimedTendered: "0", unclaimedPerformance: "-100", compliance: { tendered: true, performance: false } });
    expect(balance(change(state, accept(90), ...inspectReject({ ...key, lines: [qty(10)] })))).toMatchObject({
      inInspection: "0", awaiting: "10", unclaimedPerformance: "-10",
    });
  });

  it("shows duplicate shipments as a signed gap before acceptance", () => {
    const arrival = receive({ ...key, lines: [qty(100)] })[0];
    expect(balance(change(start(item(100, 5000)), arrival, arrival)).awaiting).toBe("-100");
  });

  it("reports the three independent bases without treating partial billing as an exception", () => {
    const state = change(start(item(100, 100)), ...receive({ ...key, lines: [qty(60)] }), accept(50), claim(40, 4000));
    const gaps = { unclaimedOrder: "60", unclaimedTendered: "20", unclaimedPerformance: "10" };
    expect(balance(state)).toMatchObject(gaps);
    expect(standing(state).legs[0]).toMatchObject(gaps);
    expect(Object.values(standing(state).compliance).every(Boolean)).toBe(true);
    const next = change(state, claim(20, 2000, "more"));
    expect(standing(next).legs[0]).toMatchObject(gaps);
    expect(standing(next, "more").compliance.performance).toBe(false);
  });

  it("keeps the signed over-delivery until ratified", () => {
    const state = change(start(item(100, 3000)), accept(104));
    expect(balance(state).backlog).toBe("-4");
    expect(balance(change(state, { ...offer, lines: [item(104, 3000)] }, commit)).backlog).toBe("0");
  });

  it("keeps reciprocal trade-in directions separate in the same currency", () => {
    const state = change(start(item(1, 5000000, "a", "outbound"), item(1, 1200000, "b")), accept(1), accept(1, "used", "b"));
    const [incoming, outgoing] = kit.exposure({ state });
    expect(incoming!.direction).toBe("inbound");
    expect(outgoing!.direction).toBe("outbound");
    expect(BigInt(outgoing!.unbilled) - BigInt(incoming!.unbilled)).toBe(3800000n);
  });

  it("bills approved weekly hours once", () => {
    const state = change(start(item(200, 15000)), accept(38), accept(41, "w2"), accept(36, "w3"), claim(115, 1725000));
    expect(balance(state)).toMatchObject({ backlog: "85", unclaimedPerformance: "0" });
  });

  it("earns a prepaid annual subscription one month at a time", () => {
    const state = change(start(item(12, 9900)), claim(12, 118800));
    expect(balance(state).accrued).toBe("-118800");
    expect(balance(change(state, ...Array.from({ length: 5 }, (_, i) => accept(1, `m${i}`))))).toMatchObject({
      accrued: "-69300", backlog: "7", unclaimedPerformance: "-7",
    });
  });

  it("forfeits unused coverage with a quantity-only credit", () => {
    const state = change(start(item(10, 15000)), claim(10, 150000), ...Array.from({ length: 6 }, (_, i) => accept(1, `h${i}`)),
      release(4), credit(4, 0));
    expect(balance(state)).toMatchObject({ fulfilled: "6", released: "4", backlog: "0", unclaimedPerformance: "0", varianceMinor: "60000" });
  });

  it("records unplanned freight and its credit without consuming goods", () => {
    const freight = { legId: "freight", direction: "inbound", qty: "0" } as const;
    const state = change(start(item(10, 700)), accept(10), claim(10, 7000),
      ...bill({ ...key, id: "fee", lines: [{ ...freight, amountMinor: "4500" }] }));
    expect(standing(state, "fee").remainingMinor).toBe("4500");
    const adjusted = change(state, ...creditMemo({ ...key, id: "rebate", credits: "fee", lines: [{ ...freight, amountMinor: "1500" }] }));
    expect(standing(adjusted, "fee").remainingMinor).toBe("3000");
    expect(balance(adjusted)).toMatchObject({ unclaimedPerformance: "0", varianceMinor: "0" });
    expect(kit.exposure({ state: adjusted })[0]!.unheld).toBe("10000");
  });

  it("cancels only the remainder and reinstates only what was released", () => {
    const state = change(start(item(40, 700)), accept(15), release(25));
    expect(balance(state)).toMatchObject({ backlog: "0", released: "25" });
    refuse(state, release(1), "ExceedsOpen");
    refuse(state, release(-26), "ExceedsOpen");
  });

  it("bounds credits by both components of the named claim, never the whole agreement", () => {
    const state = change(start(item(40, 700)), accept(40), claim(10, 7000), claim(30, 21000, "b2"));
    refuse(state, credit(11, 7700), "ExceedsReferenced");
    refuse(state, credit(0, 7001), "ExceedsReferenced");
    refuse(state, credit(1, 1, "missing"), "BadReference");
    refuse(state, { ...claim(1, 1, "bad"), lines: [charge(-1, 1)] }, "MixedSign");
    refuse(state, claim(0, 0, "bad"), "InvalidQuantity");
  });
});

describe("matching and closing", () => {
  it.each([94, 95, 100, 105, 106])("applies the agreed band cumulatively to %i of 100", n => {
    const tolerance = { qtyOverBps: 500, qtyUnderBps: 500, priceBps: 0, absMinor: "0" };
    const state = change(start({ ...line, tolerance }), accept(60), claim(60, 1200), accept(n - 60, "r2"), claim(n - 60, (n - 60) * 20, "b2"));
    expect(standing(state, "b2").compliance.order).toBe(n <= 105);
    expect(positions(state).closed).toBe(n >= 95 && n <= 105);
    expect(balance(state).backlog).toBe(String(100 - n));
  });

  it("uses exact asymmetric quantity and price tolerances, including an absolute line cap", () => {
    const tolerance = { qtyOverBps: 100, qtyUnderBps: 0, priceBps: 500, absMinor: "3" };
    const state = start({ ...line, tolerance });
    expect(standing(change(state, claim(101, 2121))).compliance).toMatchObject({ order: true, price: true, performance: false });
    expect(standing(change(state, claim(101, 2122))).compliance.price).toBe(false);
    expect(standing(change(state, claim(1, 23))).compliance.price).toBe(true);
    expect(standing(change(state, claim(1, 24))).compliance.price).toBe(false);
    refuse(empty, { ...offer, lines: [{ ...line, tolerance: { ...tolerance, priceBps: 10001 } }] }, "InvalidTolerance");
  });

  it("can close mixed goods and order-only services without inventing a receipt or closing advance invoices", () => {
    const state = change(start(item(1, 100), item(1, 200, "service")), accept(1), claim(1, 100),
      ...bill({ ...key, id: "labor", lines: [charge(1, 200, "service")] }));
    expect(positions(state).closed).toBe(false);
    expect(kit.positions({ state, ...key, orderOnlyLines: ["service"] })).toMatchObject({ closed: true, fulfilled: false });
    expect(standing(state, "labor").compliance).toMatchObject({ order: true, performance: false });
    expect(positions(state).lines[1]!.fulfilled).toBe("0");
  });

  it("routes explicit slices identically in either order and frees only the credited receipt", () => {
    const edge = (fulfillmentId: string, n: number) => ({ fulfillmentId, qty: String(n) });
    const split = [edge("R1", 1), edge("R2", 4)];
    const part = (id: string, n: number, against: typeof split) => bill({ ...key, id, lines: [{ ...charge(n, n * 700), against }] })[0];
    const reverse = (against: typeof split) => creditMemo({ ...key, id: "cm", credits: "A", lines: [{ ...charge(2, 1400), against }] })[0];
    const base = change(start(item(10, 700)), accept(6, "R1"), accept(4, "R2"));
    const apply = (edges: typeof split) => change(base, part("A", 5, edges), part("B", 5, [edge("R1", 5)]));
    const state = apply(split);
    for (const id of ["A", "B"]) {
      expect(standing(state, id)).toEqual(standing(apply(split.toReversed()), id));
      expect(standing(state, id).compliance.routing).toBe(true);
    }
    expect(positions(state).closed).toBe(true);
    refuse(state, part("C", 2, [edge("R1", 1)]), "BadRouting");
    refuse(state, reverse([edge("R1", 2)]), "BadRouting");
    const untargeted = change(state, credit(2, 1400, "A"));
    expect(standing(untargeted, "A").legs[0]!.against).toEqual(split);
    expect(standing(untargeted, "A").compliance.routing).toBe(false);
    const corrected = change(state, reverse([edge("R2", 2)]));
    expect(standing(corrected, "A").legs[0]!.against).toEqual([edge("R1", 1), edge("R2", 2)]);
    expect(balance(corrected).unclaimedPerformance).toBe("2");
    const wrong = change(corrected, part("C", 2, [edge("R1", 2)]));
    expect(standing(wrong, "C").compliance.routing).toBe(false);
    expect(positions(wrong).closed).toBe(false);
    expect(positions(change(corrected, part("C", 2, [edge("R2", 2)]))).closed).toBe(true);
  });
});
