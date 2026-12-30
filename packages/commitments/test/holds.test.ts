import { describe, expect, it } from "vitest";
import { loadEngine } from "@mayotray/host";
import { createCommitments, creditMemo, inspectAccept, invoice, placeHold, releaseHold,
  type Edit, type HoldSlice, type Snapshot } from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import { commit, ctx, key, line, offer } from "./purchase.js";

const wasm = loadCommitmentsWasm();
const kit = createCommitments({ wasm });
const empty = kit.init({ ctx }).state;
const change = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, baseTx: state.tx, ctx, edits }).state;
const standing = (state: Snapshot, claimId = "inv") => kit.standing({ state, claimId });
const exposure = (state: Snapshot) => kit.exposure({ state })[0]!;
const balance = (state: Snapshot) => kit.positions({ ...key, state }).lines[0]!;
const slice = (tag: string, amount: number) => ({ tag, amountMinor: String(amount) });
const hold = (tag: string, amount: number, claimId = "inv", legId = "a") =>
  (amount > 0 ? placeHold : releaseHold)({ ...key, claimId, legId, ...slice(tag, Math.abs(amount)) })[0];
const work = change(empty, { ...offer, lines: [{ ...line, qtyOffered: "100000", unitPriceMinor: "1" }] }, commit);
const application = (id: string, performed: number, amount: number) => [
  ...inspectAccept({ ...key, id: `r-${id}`, lines: [{ lineId: "a", qty: String(performed) }] }),
  ...invoice({ ...key, id, lines: [{ lineId: "a", qty: String(amount), amountMinor: String(amount) }] }),
];
const credit = (amount: number, extinguishHolds?: HoldSlice[]) => creditMemo({ ...key, id: "cm", credits: "inv",
  lines: [{ lineId: "a", qty: String(amount), amountMinor: String(amount), ...(extinguishHolds && { extinguishHolds }) }],
})[0];
const disputed = slice("dispute", 5000), retained = slice("holdback", 10000);
const gross = change(work, ...application("inv", 100000, 100000));
const held = change(gross, hold("holdback", 10000), hold("dispute", 5000));
const refuse = (edit: Edit, code: string) => expect(() => change(held, edit)).toThrowError(expect.objectContaining({ code }));

describe("claim-leg partitions", () => {
  it("extinguishes a named dispute atomically without reducing the unheld amount", () => {
    expect(balance(held)).toEqual(balance(gross));
    expect(standing(held)).toMatchObject({ remainingMinor: "100000", heldByTag: [disputed, retained], unheldMinor: "85000" });
    const state = change(held, credit(5000, [disputed]));
    expect(standing(state)).toMatchObject({ remainingMinor: "95000", heldByTag: [retained], unheldMinor: "85000" });
    expect(kit.toLedgerMovements({ state, eventIndex: state.events.length - 1 })).toMatchObject([
      { toStage: "held", tag: "dispute", valueMinor: "-5000" }, { toStage: "claimed", valueMinor: "-5000" },
    ]);
  });

  it("reduces only the unheld slice for a silent credit", () => {
    const state = change(held, credit(5000));
    expect(standing(state)).toMatchObject({ heldByTag: [disputed, retained], remainingMinor: "95000", unheldMinor: "80000" });
    expect(exposure(state)).toMatchObject({ unheld: "80000", heldByTag: [disputed, retained] });
  });

  it("refuses a 95k credit until the caller explicitly releases 10k", () => {
    refuse(credit(95000), "ExceedsUnheld");
    refuse(credit(95000, [disputed]), "ExceedsUnheld");
    expect(standing(change(held, credit(95000, [retained])))).toMatchObject({
      remainingMinor: "5000", unheldMinor: "0", heldByTag: [disputed],
    });
  });

  it("requires every hold for a full credit and permits an independent rebill", () => {
    refuse(credit(100000, [retained]), "ExceedsUnheld");
    const state = change(held, credit(100000, [retained, disputed]),
      ...invoice({ ...key, id: "rebill", lines: [{ lineId: "a", qty: "100000", amountMinor: "100000" }] }));
    expect(standing(state)).toMatchObject({ remainingMinor: "0", unheldMinor: "0", heldByTag: [] });
    expect(standing(state, "rebill").unheldMinor).toBe("100000");
    expect(exposure(state)).toEqual(exposure(gross));
    expect(balance(state)).toEqual(balance(gross));
  });

  it("does not silently turn a permanent diversion into a negative residual", () => {
    const state = change(held, hold("external", 2000));
    expect(standing(state).unheldMinor).toBe("83000");
    expect(() => change(state, credit(100000, [retained, disputed]))).toThrowError(expect.objectContaining({ code: "ExceedsUnheld" }));
    const extra = { ...credit(100000, [retained, disputed]), withheld: [slice("external", 2000)] };
    expect(loadEngine(wasm).run({ op: "apply", v: 1, state: held, baseTx: held.tx, ctx, edits: [extra] }))
      .toMatchObject({ ok: false, code: "InvalidRequest" });
  });

  it("bounds every tag and cannot orphan, duplicate or transfer a hold", () => {
    refuse(hold("other", -1), "ExceedsHeld");
    refuse(hold("dispute", -5001), "ExceedsHeld");
    refuse(hold("other", 85001), "ExceedsUnheld");
    refuse(credit(5000, [slice("dispute", 5001)]), "InvalidHold");
    refuse(credit(5000, [slice("dispute", 1), slice("dispute", 1)]), "InvalidHold");
    refuse(credit(6000, [slice("dispute", 6000)]), "ExceedsHeld");
    refuse(credit(1, [slice("dispute", -1)]), "InvalidHold");
    refuse(hold("other", 1, "inv", "b"), "BadReference");
    expect(standing(held).heldByTag).toEqual([disputed, retained]);
  });

  it("isolates one disputed line and unlined freight on a four-leg invoice", () => {
    const lines = [20, 30, 10].map((n, i) => ({ ...line, lineId: `l${i + 1}`, qtyOffered: String(n), unitPriceMinor: "1000" }));
    const quantities = lines.map(({ lineId, qtyOffered }) => ({ lineId, qty: qtyOffered }));
    const state = change(empty, { ...offer, lines }, commit, ...inspectAccept({ ...key, id: "r", lines: quantities }),
      ...invoice({ ...key, id: "inv", lines: [
        ...quantities.map(q => ({ ...q, amountMinor: String(Number(q.qty) * 1000) })),
        { legId: "freight", direction: "inbound", qty: "0", amountMinor: "4500" },
      ] }), hold("dispute", 5000, "inv", "l2"), hold("dispute", 4500, "inv", "freight"));
    expect(standing(state).legs.map(l => l.unheldMinor)).toEqual(["20000", "25000", "10000", "0"]);
    expect(standing(state).unheldMinor).toBe("55000");
    expect(() => change(state, hold("dispute", 10001, "inv", "l3"))).toThrowError(expect.objectContaining({ code: "ExceedsUnheld" }));
    const revised = change(state, ...creditMemo({ ...key, id: "cm", credits: "inv", lines: [
      { lineId: "l2", qty: "0", amountMinor: "5000", extinguishHolds: [disputed] },
    ] }), hold("dispute", -4500, "inv", "freight"));
    expect(standing(revised).legs.map(l => l.unheldMinor)).toEqual(["20000", "25000", "10000", "4500"]);
    expect(standing(revised).heldByTag).toEqual([]);
    expect(kit.positions({ ...key, state: revised }).lines.map(l => l.varianceMinor)).toEqual(["0", "-5000", "0"]);
  });
});

describe("cumulative progress certificates", () => {
  const apps = ["app1", "app2", "app3", "app4", "app5"];
  it("drops gross retention from ten to five percent with either explicit release policy", () => {
    const prior = change(work, ...apps.flatMap(id => [...application(id, 10000, 10000), hold("holdback", 1000, id)]));
    const before = Number(exposure(prior).unheld);
    expect(before).toBe(45000);
    const policies = [
      [hold("holdback", 500, "app6"), ...apps.map(id => hold("holdback", -500, id))],
      [hold("holdback", -1000, "app1"), hold("holdback", -1000, "app2")],
    ];
    const distributions = policies.map(edits => {
      const state = change(prior, ...application("app6", 10000, 10000), ...edits);
      const total = exposure(state);
      expect(balance(state).claimedMinor).toBe("60000");
      expect(total).toMatchObject({ heldByTag: [slice("holdback", 3000)], unheld: "57000", unbilled: "0" });
      expect(Number(total.unheld) - before).toBe(12000);
      return [...apps, "app6"].map(id => standing(state, id).unheldMinor);
    });
    expect(distributions).toEqual([
      Array(6).fill("9500"), ["10000", "10000", "9000", "9000", "9000", "10000"],
    ]);
  });

  it("can instead bill net, leaving exactly one unclaimed position and no holds", () => {
    const prior = change(work, ...apps.flatMap(id => application(id, 10000, 9000)));
    const state = change(prior, ...application("app6", 10000, 12000));
    expect(balance(state)).toMatchObject({ fulfilled: "60000", unclaimedPerformance: "3000", claimedMinor: "57000" });
    expect(exposure(state)).toMatchObject({ heldByTag: [], unheld: "57000", unbilled: "3000" });
    expect(standing(state, "app6").unheldMinor).toBe("12000");
  });
});
