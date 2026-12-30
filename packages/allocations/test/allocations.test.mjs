import { expect, it } from "vitest";
import { canonical, compileBuild, HostError, run } from "@mayotray/host";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { AllocationsError, createAllocations, fromRows, toRows } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { ctx, input, months, period, subscription, sum } from "./statement.mjs";

const wasm = compileBuild(loadAllocationsWasm());
const kit = createAllocations({ wasm });
const root = kit.init({ ctx }).state;
const scheduleId = "contract";
const plan = { method: "even_periods", targetTotalMinor: "101", remainderPolicy: "largest_remainder" };
const periods = months(3);
const create = { op: "createSchedule", scheduleId, currency: "USD", plan, periods };
const post = periodId => ({ op: "markPosted", scheduleId, periodId });
const apply = (state, ...edits) => kit.apply({ ...input(state), edits });
const start = fields => apply(root, { ...create, ...fields }).state;
const read = state => kit.getSchedule({ state, scheduleId });
const amounts = state => read(state).periods.map(p => p.amountMinor);
const min = "-9223372036854775808", max = "9223372036854775807";
const loan = extra => ({ method: "amortization", loan: { principalMinor: "1000", rate: { microBasisPoints: "0" }, ...extra } });
const refused = (fn, code, details = {}) =>
  expect(fn).toThrow(expect.objectContaining({ code, details: expect.objectContaining(details) }));

it("discovers the exact ABI and canonicalizes arbitrary metadata insertion order on both mutation and fork", () => {
  expect(kit.info()).toEqual({ abi: 1, kit: "mayotray.allocations", schema: 1, hooks: [],
    capabilities: ["apply", "fork", "getSchedule", "init", "toLedgerPostings", "validate"] });
  const raw = text => Buffer.from(run(wasm, Buffer.from(text), { initialOutputCapacity: 1 })).toString();
  const metadata = { z: "last", location: "é", a: "first", "9": "nine", "11": "eleven" };
  const frame = { op: "apply", v: 1, ...input(root), edits: [{ ...create, metadata }] };
  const response = raw(JSON.stringify(frame));
  expect(response).toBe(raw(canonical(frame)));
  const { state } = JSON.parse(response).value;
  state.schedules[0].metadata = metadata;
  expect(raw(JSON.stringify({ v: 1, op: "fork", state }))).toBe(canonical({ ok: true, v: 1, value: kit.fork({ state }) }));
  expect(JSON.parse(raw('{"op":"info","v":1,"v":1}')).code).toBe("InvalidRequest");
  expect(JSON.parse(raw('{"op":"info","v":2}')).code).toBe("UnsupportedVersion");
  expect(JSON.parse(raw('{"op":"info","v":1,"kind":"primitive"}')).code).toBe("InvalidRequest");
});

it("places signed residues deterministically without assigning inactive periods a cent", () => {
  for (const [remainderPolicy, expected] of [
    ["first_period", ["-35", "-33", "-33"]], ["last_period", ["-33", "-33", "-35"]],
    ["largest_remainder", ["-34", "-34", "-33"]],
  ]) expect(amounts(start({ plan: { ...plan, remainderPolicy, targetTotalMinor: "-101" } }))).toEqual(expected);
  const service = { ...plan, method: "exact_day_proration", serviceStartMs: "5", serviceEndMs: "20", remainderPolicy: "last_period" };
  expect(amounts(start({ plan: service, periods: [period("a", 0, 10), period("b", 10, 20), period("c", 20, 40)] })))
    .toEqual(["33", "68", "0"]);
  refused(() => start({ plan: service }), "InvalidWeight");
  refused(() => start({ periods: [period("a", 0, 10), period("b", 9, 12)] }), "InvalidPeriod");
  refused(() => start({ periods: [period("a", 0, 10), period("a", 10, 12)] }), "DuplicateId");
});

it("applies an impairment against remaining basis, with an immutable posted prefix", () => {
  const asset = costMinor => ({ method: "depreciation", remainderPolicy: "last_period",
    depreciation: { costMinor, salvageMinor: "100", formula: "straight_line" } });
  const { state } = apply(root, { ...create, plan: asset("1000") }, post("m1"));
  const modify = (cost, next = periods.slice(1)) =>
    kit.modifySchedule({ ...input(state), scheduleId, plan: asset(cost), periods: next });
  const revised = modify("751");
  expect(amounts(revised.state)).toEqual(["300", "175", "176"]);
  expect(revised.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["period/contract/m2", "period/contract/m3"]);
  expect(read(revised.state).periods[0]).toEqual(read(state).periods[0]);
  refused(() => modify("300"), "InvalidPlan");
  refused(() => modify("700", periods), "PostedPeriod");
  refused(() => modify("700", [{ ...periods[0], periodId: "reused" }]), "InvalidPeriod");
  refused(() => kit.transition({ ...input(state), target: root }), "AppendOnly");
  refused(() => kit.markPosted({ ...input(state), scheduleId, periodId: "m1" }), "PostedPeriod");
  refused(() => kit.markPosted({ ...input(state), scheduleId, periodId: "m3" }), "PostingOrder");
});

it("amortizes zero rates, balloons, early payoff, exact half cents and loan revisions", () => {
  expect(amounts(start({ plan: loan() }))).toEqual(["333", "333", "334"]);
  expect(amounts(start({ plan: loan({ paymentMinor: "600" }) }))).toEqual(["600", "400", "0"]);
  const rate = { numerator: "1", denominator: "2000" };
  const initial = start({ plan: loan({ paymentMinor: "11", rate }) });
  expect(read(initial).periods[0]).toMatchObject({ principalMinor: "10", interestMinor: "1", endingBalanceMinor: "990" });
  expect(read(initial)).toEqual(read(start({ plan: loan({ paymentMinor: "11", rate: { microBasisPoints: "50000" } }) })));
  const { state } = apply(initial, post("m1"), { op: "modifySchedule", scheduleId, periods: periods.slice(1), plan: loan() });
  expect(amounts(state)).toEqual(["10", "495", "495"]);
  const payoff = kit.terminateEarly({ ...input(state), scheduleId, targetTotalMinor: "1000", catchUpPeriod: periods[1] });
  expect(read(payoff.state).periods[1]).toMatchObject({ principalMinor: "990", interestMinor: "0", endingBalanceMinor: "0" });
  refused(() => kit.terminateEarly({ ...input(state), scheduleId, targetTotalMinor: "10" }), "InvalidPlan");
  refused(() => start({ plan: loan({ rate: { numerator: "1", denominator: "0" } }) }), "InvalidRate");
  refused(() => start({ plan: loan({ rate: { ...rate, microBasisPoints: "1" } }) }), "InvalidRate");
  refused(() => start({ plan: loan({ rate: { microBasisPoints: "1000000" }, paymentMinor: "9" }) }), "InvalidPayment");
  refused(() => start({ plan: loan({ rate: { microBasisPoints: "100000000" }, principalMinor: max }) }), "Overflow");
});

it("closes exactly on posted value or requires a distinct, future signed catch-up", () => {
  const { state } = apply(root, create, post("m1"));
  refused(() => kit.modifySchedule({ ...input(state), scheduleId, plan: { ...plan, method: "weighted_split" },
    periods: [{ ...periods[0], periodId: "renamed", weight: "1" }] }), "InvalidPeriod");
  const stop = (targetTotalMinor, extra = {}) => kit.terminateEarly({ ...input(state), scheduleId, targetTotalMinor, ...extra });
  expect(amounts(stop("34").state)).toEqual(["34"]);
  refused(() => stop("35"), "CatchUpRequired");
  refused(() => stop("35", { catchUpPeriod: periods[0] }), "PostedPeriod");
  const terminated = stop("28", { catchUpPeriod: periods[1] });
  expect(terminated.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["period/contract/m2", "period/contract/m3"]);
  const settled = apply(terminated.state, post("m2")).state;
  expect(read(settled).periods.at(-1)).toMatchObject({ posted: true, amountMinor: "-6" });
  refused(() => apply(settled, { op: "modifySchedule", scheduleId, plan, periods }), "Terminated");
  refused(() => apply(settled, post("m2")), "PostedPeriod");
});

it("maps neutral loan movements to balanced ledger lines and swaps the mapping on credits", () => {
  const state = start({ plan: loan({ paymentMinor: "100", rate: { numerator: "1", denominator: "100" } }) });
  const entries = kit.toLedgerPostings({ state, scheduleId, periodId: "m1" });
  expect(entries.map(p => p.component)).toEqual(["principal", "interest"]);
  const { postings } = subscription(kit);
  expect(postings).toEqual([{ component: "allocation", reversed: true,
    lines: [{ side: "debit", amount: "1988", currency: "USD" }, { side: "credit", amount: "1988", currency: "USD" }] }]);
  const ledger = createLedger({ wasm: loadLedgerWasm() });
  const { state: journal } = ledger.apply({ ...input(ledger.init({ ctx }).state), edits: [
    ...["source", "sink"].map(id => ({ op: "createAccount", currency: "USD", id, kind: "asset" })),
    ...[...entries, ...postings].map(({ component, lines, reversed }) => ({
      op: "post", date: "2026-01-31", id: component, lines: lines.map(line => ({
        ...line, accountId: (line.side === "debit") !== reversed ? "sink" : "source",
      })),
    })),
  ] });
  expect(ledger.trialBalance({ state: journal }).totals).toEqual([{ currency: "USD", debits: "2088", credits: "2088" }]);
});

it("rejects malformed frames, overflow and over-budget inputs with a typed refusal", () => {
  expect(() => start({ periods: [] })).toThrow(AllocationsError);
  expect(() => start({ periods: [] })).toThrow(HostError);
  for (const targetTotalMinor of [min, max]) {
    const state = start({ plan: { ...plan, method: "weighted_split", targetTotalMinor },
      periods: [1, 2, 3].map((weight, i) => ({ ...periods[i], weight: String(weight) })) });
    expect(sum(read(state).periods)).toBe(BigInt(targetTotalMinor));
  }
  for (const targetTotalMinor of ["-0", "+1", "01", "1.0", "1e2", "9223372036854775808", 100, null]) {
    refused(() => start({ plan: { ...plan, targetTotalMinor } }), "InvalidRequest");
  }
  refused(() => start({ plan: { ...plan, serviceStartMs: "0" } }), "InvalidPlan");
  refused(() => start({ plan: { ...plan, method: "weighted_split" }, periods: [{ ...periods[0], weight: "-1" }] }), "InvalidWeight");
  refused(() => start({ plan: { ...plan, method: "weighted_split" },
    periods: [{ ...periods[0], weight: max }, { ...periods[1], weight: "1" }] }), "Overflow");
  refused(() => start({ periods: months(4097) }), "LimitExceeded", { reason: "periods", observed: 4097, limit: 4096 });
  refused(() => start({ plan: loan(), periods: months(601) }), "LimitExceeded", { reason: "installments", observed: 601, limit: 600 });
  refused(() => start({ metadata: { note: "é".repeat(257) } }), "LimitExceeded", { reason: "metadataValueBytes", observed: 514, limit: 512 });
  refused(() => apply(root, ...Array(257).fill(create)), "LimitExceeded", { reason: "edits", observed: 257, limit: 256 });
  refused(() => kit.apply({ ...input(root), baseTx: "1", edits: [create] }), "Conflict", { headTx: "0" });
});

it("keeps failed batches atomic and round trips sparse rows, including retired revisions", () => {
  const state = subscription(kit).canceled;
  const before = canonical(state);
  refused(() => apply(state, create, post("m2")), "PostingOrder");
  expect(canonical(state)).toBe(before);
  const rows = toRows(state);
  expect(fromRows(rows.toReversed())).toEqual(state);
  expect(kit.fork({ state }).state).toEqual({ ...state, tx: "0" });
  refused(() => fromRows(rows.slice(0, -1)), "CorruptHistory");
  refused(() => fromRows([...rows, rows.at(-1)]), "CorruptHistory");
  const forged = structuredClone(state);
  forged.schedules[0].revisions[0].postedCount = 20;
  refused(() => kit.validate({ state: forged }), "InvalidSnapshot");
});
