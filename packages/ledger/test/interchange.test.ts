import { createLedger } from "@mayotray/ledger";
import type { Edit, Snapshot } from "@mayotray/ledger";
import { exportBeancount, importBeancount, LedgerInterchangeError } from "@mayotray/ledger/beancount";
import { exportIif, importIif } from "@mayotray/ledger/iif";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { describe, expect, it } from "vitest";
import { account, ctx, day, line, post } from "./fixtures.js";
import { replayInterchange } from "./interchange-replay.js";

const wasm = new WebAssembly.Module(loadLedgerWasm());
function replay(edits: Edit[]) {
  const ledger = createLedger({ wasm });
  const { state } = ledger.init({ ctx });
  return ledger.apply({ state, baseTx: state.tx, ctx, edits }).state;
}

const { beancount, iif, original, fromBeancount, fromIif } = replayInterchange(wasm);

it("replays both journals through fresh Wasm engines, preserving the full trial balance and journal", () => {
  expect(original.trialBalance.totals).toEqual([
    { currency: "JPY", credits: "300", debits: "300" },
    { currency: "KWD", credits: "9223372036854775807", debits: "9223372036854775807" },
    { currency: "USD", credits: "12750", debits: "12750" },
  ]);
  for (const result of [fromBeancount, fromIif]) {
    expect(result.trialBalance).toEqual(original.trialBalance);
    expect(result.state).toEqual(original.state);
  }
  expect(exportIif(fromIif.state)).toBe(exportIif(original.state));
  expect(exportBeancount(fromBeancount.state)).toBe(exportBeancount(original.state));
});

it.each([
  ["BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF", "12"],
  ["BHD IQD JOD KWD LYD OMR TND", "12000"],
  ["CLF UYW", "120000"],
])("uses ISO 4217 minor units for Beancount and IIF imports of %s", (currencies, minor) => {
  for (const currency of currencies.split(" ")) {
    const bean = `2026-01-01 open Assets:Bank ${currency}
2026-01-01 open Income:Trade ${currency}
2026-01-02 * "Trade"
  Assets:Bank 12 ${currency}
  Income:Trade -12 ${currency}`;
    const iif = `!ACCNT\tNAME\tACCNTTYPE\tCURRENCY
ACCNT\tBank\tBANK\t${currency}
ACCNT\tTrade\tINC\t${currency}
!TRNS\tTRNSTYPE\tDATE\tACCNT\tAMOUNT
!SPL\tTRNSTYPE\tDATE\tACCNT\tAMOUNT
!ENDTRNS
TRNS\tGENERAL JOURNAL\t01/02/2026\tBank\t12
SPL\tGENERAL JOURNAL\t01/02/2026\tTrade\t-12
ENDTRNS`;
    const beanState = replay(importBeancount(bean).edits);
    const iifState = replay(importIif(iif).edits);
    for (const state of [beanState, iifState]) {
      expect(state.entries[0]?.lines, currency).toMatchObject([
        { currency, amount: minor, side: "debit" }, { currency, amount: minor, side: "credit" },
      ]);
    }
    const decimal = minor.length === 2 ? "12" : `12.${"0".repeat(minor.length - 2)}`;
    expect(exportBeancount(beanState)).toContain(`  Assets:Assets-Bank  ${decimal} ${currency}`);
    expect(exportIif(iifState)).toContain(`\tBank\t${decimal}\t`);
  }
});

describe("Beancount", () => {
  const chart = "2024-01-01 open Assets:Cash USD\n2024-01-01 open Income:Sales USD\n";
  const sale = `${chart}2024-02-29 * "Sale"\n  Assets:Cash  125.50 USD\n  Income:Sales\n`;

  it("writes normalized paths, exact decimals, escaped strings, tags, links and deterministic metadata", () => {
    expect(beancount).toContain("2026-01-01 open Assets:Cash USD\n");
    expect(beancount).toContain('2026-01-01 * "A & B" "Counter\\t\\"sale\\"; café\\nSecond line" #paid ^receipt-1');
    expect(beancount).toContain("  Assets:Cash  125.50 USD\n  Income:Sales  -125.50 USD\n");
    expect(beancount).toContain("  Assets:Cash:Pet-till  0.99 USD");
    expect(beancount).toContain("  Expenses:Cost  9223372036854775.807 KWD");
    expect(beancount).toContain("  Assets:Bank  150 JPY");
    expect(importBeancount(beancount).directives).toContainEqual(expect.objectContaining({
      flag: "*", payee: "A & B", narration: 'Counter\t"sale"; café\nSecond line', tags: ["paid"], links: ["receipt-1"],
      metadata: { "mayotray-id": "sale", receipt: 'Drawer "2"' },
    }));
    const collision = replay([account("pet-till", "asset"), account("pet_till", "asset"),
      account("pet_till.float", "asset"), account("-a", "expense")]);
    const text = exportBeancount(collision);
    expect(text).toContain("Assets:Pet-till-2 USD");
    expect(text).toContain("Assets:Pet-till-2:Float USD");
    expect(replay(importBeancount(text).edits)).toEqual(collision);
  });

  it("refuses header injection or unsupported metadata rather than writing a second directive", () => {
    for (const sale of [
      { tags: ["paid\n2026-02-03 close Assets:Cash"] }, { metadata: { "mayotray-id": "other" } },
      { metadata: { "bad: key": "injected" } }, { narration: "\0" },
    ]) {
      expect(() => exportBeancount(original.state, { transactions: { sale } })).toThrow(LedgerInterchangeError);
    }
  });

  it("retains annotations, infers an open currency and fills the elided middle leg exactly", () => {
    const text = `; header
2024-01-01 open Assets:Cash
  bank: "Downtown; office" ; trailing comment
2024-01-01 open Expenses:Fees USD
2024-01-01 open Income:Sales USD
2024-02-29 ! "Payee" "Line; \\"one\\"" #review ^order-1 ; comment
  paid: TRUE
  tax: 0.01 USD
  invoice-date: 2024-02-28
  Income:Sales -90,071,992,547,409.93 USD
  Assets:Cash ; balancing posting
    proof: "deposit"
  Expenses:Fees +0.0100 USD
2024-03-01 close Assets:Cash
  reason: "consolidated"`;
    const { edits, directives } = importBeancount("\uFEFF" + text.replaceAll("\n", "\r\n"));
    expect(directives[0]).toMatchObject({ metadata: { bank: "Downtown; office" } });
    expect(directives[3]).toMatchObject({ flag: "!", payee: "Payee", narration: 'Line; "one"',
      metadata: { paid: "TRUE", tax: "0.01 USD", "invoice-date": "2024-02-28" } });
    expect(directives.at(-1)).toMatchObject({ type: "close", metadata: { reason: "consolidated" } });
    expect(directives[3]?.type === "transaction" && directives[3].postings[1]?.metadata).toEqual({ proof: "deposit" });
    const state = replay(edits);
    expect(state.entries[0]?.lines).toEqual([
      line("Income-Sales", "credit", "9007199254740993"), line("Assets-Cash", "debit", "9007199254740992"),
      line("Expenses-Fees", "debit", "1"),
    ]);
    expect(state.accounts[0]).toMatchObject({ id: "Assets-Cash", currency: "USD", archivedAt: 1 });
  });

  it("uses independent currency residuals and an exact minor-unit ratio when no rate is supplied", () => {
    const text = `${chart}2024-01-01 open Assets:Bank JPY
2024-01-01 open Equity:Capital JPY
2024-01-02 * "exchange"
  Assets:Cash 1.00 USD
  Income:Sales -1.00 USD
  Equity:Capital -151 JPY
  Assets:Bank JPY`;
    expect(replay(importBeancount(text).edits).entries[0]?.rate).toEqual({
      base: "USD", quote: "JPY", numerator: "151", denominator: "100",
    });
  });

  it("refuses balanced journals above native turnover or expanded snapshot limits", () => {
    const overflow = sale.replace("125.50", "92233720368547758.07") + sale.slice(chart.length);
    expect(() => importBeancount(overflow)).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
    const block = '2024-02-29 * "sale"\n' + "  Assets:Cash 1 USD\n  Income:Sales -1 USD\n".repeat(32);
    expect(() => importBeancount(chart + block.repeat(480))).toThrow(/native snapshot/);
  });

  it.each([
    sale.replace("02-29", "02-30"), sale.replace("2024-02", "2023-02"), sale + "2024-02-01 close Assets:Cash",
    sale + "2024-04-01 close Assets:Other", sale + chart, sale.replace('"Sale"', '"Sale'),
    sale.replace('"Sale"', '"Sale\\x"'), sale.replace('"Sale"', '"Sale" trailing'), sale.replace("125.50", "1e3"),
    sale.replace("125.50", "125.501"), sale.replace("125.50", "1,25.50"), sale.replace("125.50", "0"),
    sale.replace("125.50", "92233720368547758.08"), sale.replace("125.50 USD", "1 EUR"),
    sale.replace("125.50 USD", ""), sale + "  Assets:Cash\n", sale + "  Assets:Cash -125.5 USD",
    sale.trimEnd() + " -125.49 USD", sale.trimEnd() + " -125.50 EUR", sale.trimEnd() + " -125.50 USD @ 1 EUR",
    sale + "2024-03-01 balance Assets:Cash 125.50 USD", sale + "  key: 1\n  key: 2",
    sale + "  key: unquoted words", sale + "  mayotray-id: \"bad\"", sale + "  key: \"unterminated",
    chart + "2024-01-01 * \"empty\"", chart + "  " + "a".repeat(16384), ";\n".repeat(65537),
    `${chart}2024-01-01 * "too many"\n` + "  Assets:Cash 1 USD\n".repeat(65),
    sale.replace("125.50", "1".repeat(8000)), sale.replace("Sale", "\uD800"),
  ])("rejects malformed, inexact and ambiguous input %#", text => {
    expect(() => importBeancount(text)).toThrow(LedgerInterchangeError);
  });
});

describe("IIF", () => {
  const text = `!ACCNT\tNAME\tACCNTTYPE\tDESC
ACCNT\t"Checking\tmain"\tBANK\t"first ""quote""\nsecond"
ACCNT\tSales:Online\tINC
!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tCLASS\tAMOUNT\tDOCNUM\tMEMO
!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tCLASS\tAMOUNT\tDOCNUM\tMEMO
!ENDTRNS\t\t
TRNS\t1\tGENERAL JOURNAL\t2/9/2026\t"Checking\tmain"\tEU\t1,125.50\tINV-1\t"Line 1\r\nLine 2"
SPL\t2\tGENERAL JOURNAL\t2/9/2026\tSales:Online\tEU\t-1125.50
ENDTRNS`;
  it("emits signed GENERAL JOURNAL blocks and quotes embedded separators, quotes and line breaks", () => {
    expect(iif).toContain("!ACCNT\tNAME\tACCNTTYPE\tDESC\r\n");
    expect(iif).toContain('TRNS\tGENERAL JOURNAL\t01/01/2026\tcash\t125.50\tsale\t"Counter\t""sale""; café\nSecond line"\r\n');
    expect(iif).toContain("SPL\tGENERAL JOURNAL\t01/01/2026\tsales\t-125.50\tsale\t\r\nENDTRNS\r\n");
    expect(importIif(iif).journals[0]?.transaction.MEMO).toBe('Counter\t"sale"; café\nSecond line');
  });

  it("reads an independently written chart and split, keeping optional columns and multiline values", () => {
    const { edits, accounts, journals } = importIif(text, { defaultCurrency: "EUR" });
    expect(accounts[0]?.DESC).toBe('first "quote"\nsecond');
    expect(journals[0]?.transaction).toMatchObject({ CLASS: "EU", MEMO: "Line 1\r\nLine 2" });
    expect(replay(edits).entries).toEqual([{
      id: "INV-1", date: "2026-02-09", lines: [
        line("Checking-main", "debit", "112550", "EUR"), line("Sales-Online", "credit", "112550", "EUR"),
      ],
    }]);
  });

  it.each([
    text.replace("ENDTRNS\t\t", "ENDTRNS\tEXTRA"), text.replace("\nENDTRNS", ""), text + "\nENDTRNS",
    text.replace("\nSPL\t", "\nTRNS\t"), text.replace("\nTRNS\t", "\nSPL\t"), text.replace("INC", "BAD"),
    text.replace("TRNSID", "AMOUNT"), text.replace("AMOUNT", "VALUE"), text.replace("BANK", "AR\t1\textra"),
    text.replace("GENERAL JOURNAL", "CHECK"), text.replace("2/9/2026", "2/8/2026"), text.replace("2/9/2026", "2/29/2026"),
    text.replace("1,125.50", "1.123"), text.replace("-1125.50", "1125.50"), text.replace("-1125.50", "-1125.49"),
    text.replace("1,125.50", "4e2"), text.replace("Checking", "Other"), text.replace("Line 2\"", "Line 2\"x"),
    text.replace("Line 2\"", "Line 2"), text + "\n!CUST\tNAME", text + "\n" + "\t".repeat(65),
    text.replace("Line 1", "\0"), text.replace("Line 1", "x".repeat(4097)), '"'.repeat(8195),
  ])("refuses invalid IIF %#", source => {
    expect(() => importIif(source)).toThrow(LedgerInterchangeError);
  });
});

for (const [name, encode, decode] of [
  ["Beancount", exportBeancount, importBeancount], ["IIF", exportIif, importIif],
] as const) {
  it(`${name} makes custom precision explicit and refuses mismatched scales`, () => {
    const options = { scales: { BTC: 8 } };
    const state = replay([account("bank", "asset", "BTC"), account("owner", "equity", "BTC"),
      post("one", 1, line("bank", "debit", "1", "BTC"), line("owner", "credit", "1", "BTC"))]);
    const text = encode(state, options);
    expect(text).toContain("0.00000001");
    expect(() => decode(text)).toThrow(LedgerInterchangeError);
    expect(replay(decode(text, options).edits)).toEqual(state);
    expect(() => encode(state, { scales: { BTC: 19 } })).toThrow(LedgerInterchangeError);
  });

  it(`${name} refuses forged snapshots, unsupported history, excessive input and untrusted rate or reversal hints`, () => {
    const state = original.state;
    for (const snapshot of [
      { ...state, closes: [{ position: 4, through: day(31) }] },
      { ...state, accounts: [...state.accounts, { id: "bad\nname", kind: "asset", currency: "USD" }] },
      { ...state, entries: [{ ...state.entries[0], date: "2026-01-01\nENDTRNS" }] },
      { ...state, entries: [{ ...state.entries[0], lines: [state.entries[0]?.lines[0], { amount: 1 }] }] },
      { ...state, entries: Array(4097).fill(state.entries[0]) },
    ]) expect(() => encode(snapshot as Snapshot)).toThrow(LedgerInterchangeError);
    const text = encode(state);
    expect(() => decode(text.replace("USD/JPY/3/2", "USD/JPY/4/2"))).toThrow(expect.objectContaining({ code: "InvalidRate" }));
    const forged = name === "Beancount" ? text.replace('mayotray-reverses: "fx"', 'mayotray-reverses: "sale"') :
      text.replace("USD/JPY/3/2:fx", "USD/JPY/3/2:sale");
    expect(() => decode(forged)).toThrow(expect.objectContaining({ code: "InvalidEntry" }));
    expect(() => decode(text.replaceAll("fx-undo", "fx"))).toThrow(LedgerInterchangeError);
    expect(() => decode(" ".repeat(4 * 1024 * 1024 + 1))).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
  });
}
