import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLedger, ledgerWasmUrl } from "@mayotray/ledger";
import type { Edit, Snapshot } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { expect, it } from "vitest";
import { account, ctx, day, line, post, received, returned, reverse } from "./fixtures.js";

const bytes = loadLedgerWasm();
const module = new WebAssembly.Module(bytes);
const ledger = createLedger({ wasm: module });
const init = () => ledger.init({ ctx }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => ledger.apply({ state, baseTx: state.tx, ctx, edits });

it("uses the public Node, Wasm asset, and runtime-agnostic byte and module entrypoints", async () => {
  assert(ledgerWasmUrl);
  expect(new URL(import.meta.resolve("@mayotray/ledger/wasm/ledger.wasm")).href).toBe(ledgerWasmUrl.href);
  expect(bytes).toEqual(readFileSync(ledgerWasmUrl));
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(WebAssembly.Module.exports(module).map(({ name }) => name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  const fromResponse = createLedger({ wasm: await new Response(bytes).arrayBuffer() });
  expect(fromResponse.info()).toMatchObject({ abi: 1, kit: "mayotray.ledger", schema: 1, hooks: [] });
  expect(fromResponse.init({ ctx }).state).toEqual(init());
  expect(init()).toEqual({ engine: "mayotray.ledger/1", schema: 1, tx: "0", accounts: [], closes: [], entries: [] });
});

it("balances the penny error but independently reconciles cash, gain and receivables", () => {
  const { state: invoiced } = apply(init(),
    account("ar", "asset"), account("cash", "asset"), account("gain", "income"), account("sales", "income"),
    post("invoice", 1, line("ar", "debit", "11000"), line("sales", "credit", "11000")));
  for (const penny of [0n, 1n]) {
    const cash = 11200n + penny;
    const gain = 200n + penny;
    const { state } = apply(invoiced, post("paid", 17,
      line("cash", "debit", String(cash)), line("ar", "credit", "11000"), line("gain", "credit", String(gain))));
    const trial = ledger.trialBalance({ state });
    expect(trial.totals).toEqual([{ currency: "USD", debits: String(cash + 11000n), credits: String(cash + 11000n) }]);
    const external = new Map([["cash", 11200n], ["gain", 200n], ["ar", 0n]]);
    const variances = trial.rows.filter(row => external.has(row.accountId)).map(row =>
      BigInt(row.balance) - external.get(row.accountId)!);
    expect(variances).toEqual([0n, penny, penny]);
  }
});

it("explains the day-23 correction without reopening day 22", () => {
  const { state: paid } = apply(init(), ...received);
  expect(() => apply(paid, reverse("payment", "too-early", 22))).toThrowError(expect.objectContaining({
    code: "PeriodClosed", details: { editIndex: 0 },
  }));
  const { state, diff } = apply(paid, ...returned);
  expect(state.entries.slice(0, 3)).toEqual(paid.entries);
  expect(ledger.validate({ state })).toEqual({ tx: "2" });
  expect(ledger.explainBalance({ state, accountId: "cash" }).balance).toBe("0");
  const ar = ledger.explainBalance({ state, accountId: "ar" });
  expect(ar.balance).toBe("20012");
  expect(ar.postings.map(({ entry, delta, balance, reversedBy }) => [entry.id, delta, balance, entry.reverses, reversedBy])).toEqual([
    ["principal", "20000", "20000", undefined, undefined],
    ["payment", "-10000", "10000", undefined, "returned"],
    ["interim", "6", "10006", undefined, "undo-interest"],
    ["returned", "10000", "20006", "payment", undefined],
    ["undo-interest", "-6", "20000", "interim", undefined],
    ["corrected", "12", "20012", undefined, undefined],
  ]);
  expect(ledger.accountLedger({ state, accountId: "ar" })).toEqual(ar.postings);
  expect(ledger.balanceSheet({ state, asOfDate: day(22) }).totals).toEqual([
    { assets: "20006", currency: "USD", earnings: "6", equity: "20000", liabilities: "0" },
  ]);
  expect(ledger.incomeStatement({ state, fromDate: day(23), toDate: day(23) }).totals).toEqual([
    { currency: "USD", expenses: "0", income: "6", netIncome: "6" },
  ]);
  expect(diff.recomputedDependents).toContainEqual({ element: { named: { namespace: "mayotray.ledger", key: "reversedBy/payment" } } });
  expect(() => apply(state, reverse("payment", "again", 24))).toThrowError(expect.objectContaining({ code: "AlreadyReversed" }));
  expect(() => ledger.transition({ state, target: paid, baseTx: state.tx, ctx })).toThrowError(expect.objectContaining({
    code: "AppendOnly",
  }));
  expect(ledger.fork({ state }).state).toEqual({ ...state, tx: "0" });
});

it("checks the exact FX ratio on posting and snapshot validation without rounding or wrapping", () => {
  const { state: chart } = apply(init(),
    account("bank", "asset"), account("clearing", "liability"),
    account("ar", "asset", "EUR"), account("bridge", "liability", "EUR"));
  const base = 1n << 62n;
  const quote = (1n << 63n) - 1n;
  const legs = post("exchange", 17,
    line("bank", "debit", String(quote)), line("clearing", "credit", String(quote)),
    line("bridge", "debit", String(base), "EUR"), line("ar", "credit", String(base), "EUR"));
  const rate = { base: "EUR", quote: "USD", numerator: String(quote), denominator: String(base) };
  const { state } = apply(chart, { ...legs, rate });
  expect(ledger.validate({ state })).toEqual({ tx: "2" });
  for (const numerator of [quote - 1n, quote - 4n]) {
    const wrong = { ...rate, numerator: String(numerator) };
    expect(() => apply(chart, { ...legs, rate: wrong })).toThrowError(expect.objectContaining({
      code: "InvalidRate", details: { editIndex: 0 },
    }));
    const tampered = { ...state, entries: [{ ...state.entries[0]!, rate: wrong }] };
    expect(() => ledger.validate({ state: tampered })).toThrowError(expect.objectContaining({ code: "InvalidRate" }));
  }
});

it("preserves i64 minor units and rational FX metadata, and refuses an unbalanced batch atomically", () => {
  const { state: chart } = apply(init(),
    account("bank", "asset"), account("clearing", "liability"),
    account("ar", "asset", "EUR"), account("bridge", "liability", "EUR"));
  const legs = post("exchange", 17,
    line("bank", "debit", "11200"), line("clearing", "credit", "11200"),
    line("bridge", "debit", "10000", "EUR"), line("ar", "credit", "10000", "EUR"));
  const rate = { base: "EUR", quote: "USD", numerator: "112", denominator: "100" };
  expect(() => apply(chart, legs)).toThrowError(expect.objectContaining({ code: "InvalidRate" }));
  const { state } = apply(chart, { ...legs, rate }, reverse("exchange", "undo", 18));
  expect(state.entries[1]?.rate).toEqual(rate);
  expect(ledger.trialBalance({ state, asOfDate: day(17) }).totals).toEqual([
    { currency: "EUR", debits: "10000", credits: "10000" },
    { currency: "USD", debits: "11200", credits: "11200" },
  ]);
  expect(ledger.trialBalance({ state, asOfDate: null }).rows.every(row => row.balance === "0")).toBe(true);

  const max = "9223372036854775807";
  const transfer = (debit: string, credit: string) => post("transfer", 17, line("bank", "debit", debit), line("clearing", "credit", credit));
  const huge = apply(chart, transfer(max, max)).state;
  expect(ledger.explainBalance({ state: huge, accountId: "bank" }).balance).toBe(max);
  expect(() => apply(chart, transfer("9223372036854775808", max))).toThrowError(expect.objectContaining({ code: "InvalidAmount" }));
  expect(() => apply(chart, { ...legs, rate }, transfer("3", "2"))).toThrowError(expect.objectContaining({
    code: "UnbalancedEntry", details: { editIndex: 1 },
  }));
  expect(ledger.trialBalance({ state: chart }).rows.every(row => row.balance === "0")).toBe(true);
});
