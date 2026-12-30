import { describe, expect, it } from "vitest";
import { canonical, loadEngine } from "@mayotray/host";
import { CommitmentsError, createCommitments, fromRows, HostError, placeHold, toRows, type Edit, type Snapshot } from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { commit, credit, ctx, invoice, key, line, offer, purchase, receipt, replacement } from "./purchase.js";
import { stress } from "./stress.js";

const wasm = loadCommitmentsWasm();
const kit = createCommitments({ wasm });
const empty = kit.init({ ctx }).state;
const change = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, baseTx: state.tx, ctx, edits }).state;
const refusal = (code: string, details: object = {}) => expect.objectContaining({ code, details: expect.objectContaining(details) });

describe("commercial journal", () => {
  it("posts both gross bill and credit, restoring the agreed cost and clearing the price variance", async () => {
    const result = await purchase(wasm, loadLedgerWasm());
    expect(result.current).toMatchObject({ inForce: true, fulfilled: true, closed: true, committedMinor: "2000" });
    expect(result.partial.lines[0]).toMatchObject({ backlog: "40", unclaimedPerformance: "60", inInspection: "0" });
    expect(result.prior).toMatchObject({ compliance: { price: false }, unheldMinor: "1800" });
    expect(result.standing).toMatchObject({ compliance: { price: true }, unheldMinor: "1900",
      heldByTag: [{ tag: "retention", amountMinor: "100" }] });
    expect(result.movements).toMatchObject([{ valueMinor: "2000", varianceMinor: "200" }, { valueMinor: "0", varianceMinor: "-200" }]);
    expect(result.trial.rows.map(r => r.balance)).toEqual(["2000", "2000", "0"]);
    expect(result.trial.totals).toEqual([{ currency: "USD", credits: "2400", debits: "2400" }]);
    expect(result.digest).toHaveLength(32);
  });

  it("refuses expired quotes at the caller's clock, retaining the old revision after renewal", () => {
    const expired = change(empty, { ...offer, validUntilMs: "99" });
    expect(() => change(expired, commit)).toThrowError(refusal("Expired"));
    const renewed = change(expired, { ...offer, validUntilMs: "100" }, commit);
    expect(kit.positions({ state: renewed, ...key }).inForce).toBe(true);
    expect(renewed.events[0]).toMatchObject({ edit: { validUntilMs: "99" } });
  });

  it("persists sparse event rows, with detached forks and canonical selector ordering", () => {
    const result = kit.apply({ state: empty, baseTx: "0", ctx, edits: [
      offer, commit, receipt, replacement, invoice, ...placeHold({ ...key, legId: "a", claimId: "bill", tag: "dispute", amountMinor: "200" }),
    ] });
    expect(result.diff.changedInputs.map(c => c.element.named.key)).toEqual(["agreement/po"]);
    expect(result.diff.recomputedDependents.map(c => c.element.named.key)).toEqual([
      "exposure", "movements/0", "movements/1", "movements/2", "movements/3", "movements/4", "movements/5", "positions/po", "standing/po",
    ]);
    const rows = toRows(result.state);
    expect(fromRows(rows.toReversed())).toEqual(result.state);
    expect(() => fromRows(rows.toSpliced(2, 1))).toThrowError(refusal("CorruptHistory"));
    expect(kit.fork({ state: result.state }).state).toEqual({ ...result.state, tx: "0" });
    const original = canonical(result);
    expect(() => change(result.state, credit, credit)).toThrowError(refusal("DuplicateId", { editIndex: 1 }));
    expect(canonical(result)).toBe(original);
    expect(() => kit.transition({ state: result.state, target: empty, baseTx: "1", ctx })).toThrowError(refusal("AppendOnly"));
    expect(() => kit.apply({ state: result.state, baseTx: "0", ctx, edits: [] })).toThrowError(refusal("Conflict", { headTx: "1" }));
  });

  it("reports bounded, typed refusals and rejects hostile snapshots on reads too", () => {
    const cause = new Error("test");
    const err = new CommitmentsError("InvalidRequest", { key: "test" }, { cause });
    expect(err).toBeInstanceOf(HostError);
    expect(err.cause).toBe(cause);
    expect(() => change(empty, { ...offer, lines: Array(1025).fill(line) }))
      .toThrowError(refusal("LimitExceeded", { reason: "lines", observed: 1025, limit: 1024 }));
    expect(() => change(empty, ...Array(129).fill(offer)))
      .toThrowError(refusal("LimitExceeded", { reason: "edits", observed: 129, limit: 128 }));
    expect(() => change(empty, { ...offer, lines: [line, line] })).toThrowError(refusal("DuplicateId"));
    expect(() => kit.exposure({ state: { ...empty, events: [{ clockMs: "0", edit: commit }] } })).toThrowError(refusal("NotFound"));
    expect(() => kit.init({ ctx: { ...ctx, seed: "-1" } })).toThrowError(refusal("InvalidContext"));
    const guest = loadEngine(wasm);
    for (const qtyOffered of [1, "01", "-0", "1.5", "9223372036854775808"]) {
      expect(guest.run({ op: "apply", v: 1, baseTx: "0", state: empty, ctx,
        edits: [{ ...offer, lines: [{ ...line, qtyOffered }] }] })).toMatchObject({ ok: false, code: "InvalidRequest" });
    }
  });

  it("retains the full signed positive range without rounding and refuses overflow", () => {
    const max = "9223372036854775807";
    const large = { ...offer, lines: [{ ...line, qtyOffered: max, unitPriceMinor: "1" }] };
    const state = change(empty, large, commit,
      { action: "claim", id: "large", ...key, lines: [{ lineId: "a", qty: max, amountMinor: max }] });
    expect(kit.standing({ state, claimId: "large" }).compliance.order).toBe(true);
    expect(kit.toLedgerMovements({ state, eventIndex: 2 })[0]).toMatchObject({ valueMinor: max, varianceMinor: "0" });
    expect(() => change(empty, { ...offer, lines: [{ ...line, qtyOffered: max }] })).toThrowError(refusal("Overflow"));
    expect(() => change(state, { action: "claim", id: "more", ...key, lines: [{ lineId: "a", qty: "1", amountMinor: "0" }] }))
      .toThrowError(refusal("Overflow"));
    const min = "-9223372036854775808";
    expect(() => change(state, { action: "claim", id: "all", credits: "large", ...key,
      lines: [{ lineId: "a", qty: "0", amountMinor: min }] })).toThrowError(refusal("ExceedsReferenced"));
    expect(() => change(state, { action: "hold", ...key, claimId: "large", legId: "a", tag: "x", amountMinor: min }))
      .toThrowError(refusal("ExceedsHeld"));
  });

  it("conserves all 1,000 lines and separates inbound USD and outbound EUR using a BigInt oracle", () => {
    const { balances, exposure, state } = stress(kit);
    expect(balances.flat()).toHaveLength(1000);
    const expected = balances.map((lines, j) => {
      let unbilled = 0n, backlog = 0n, unheld = 0n;
      for (const [i, row] of lines.entries()) {
        const price = BigInt(i + (j ? 7 : 11));
        const accepted = BigInt(i + 57);
        expect(BigInt(row.committed) - BigInt(row.released)).toBe(accepted + BigInt(row.backlog));
        expect(accepted).toBe(BigInt(row.claimedQty) + BigInt(row.unclaimedPerformance));
        expect(BigInt(row.accrued)).toBe(19n * price);
        expect(BigInt(row.claimedMinor)).toBe(BigInt(i + 38) * price);
        unbilled += 19n * price;
        backlog += 43n * price;
        unheld += BigInt(i + 38) * price;
      }
      return { currency: j ? "USD" : "EUR", direction: j ? "inbound" : "outbound", backlog: String(backlog),
        unbilled: String(unbilled), unearned: "0", unheld: String(unheld), heldByTag: [] };
    });
    expect(exposure).toEqual(expected);
    expect(kit.exposure({ state: fromRows(toRows(state)) })).toEqual(expected);
  });
});
