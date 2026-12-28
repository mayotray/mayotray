import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  canonical, createDurableHost, createWasmBrainPort, HostError, loadEngine, MemoryStorage, parseCanonical,
  type JournalDiff, type Kit,
} from "@mayotray/host";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const module = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/ledger/wasm/ledger.wasm"))));
const ledger = loadEngine(module);

type Kind = "asset" | "liability" | "equity" | "income" | "expense";
type Side = "debit" | "credit";
type Account = { id: string; currency: string; kind: Kind; archivedAt?: number };
type Line = { accountId: string; currency: string; side: Side; amount: string };
type Rate = { base: string; quote: string; numerator: string; denominator: string };
type Entry = { id: string; date: string; lines: Line[]; rate?: Rate; reverses?: string };
type State = {
  accounts: Account[]; closes: { position: number; through: string }[];
  engine: "mayotray.ledger/1"; entries: Entry[]; schema: 1; tx: string;
};
type Posting = { balance: string; delta: string; entry: Entry; reversedBy?: string };
type Report = { rows: { accountId: string; balance: string }[]; totals: object[]; tx: string };

function call<T>(op: string, input: object = {}): T {
  const reply = ledger.run({ op, v: 1, ...input });
  if (!reply.ok) throw new HostError(reply.code, reply.details);
  return reply.value as T;
}

const init = () => call<{ state: State }>("init", { ctx }).state;
const apply = (state: State, ...edits: object[]) =>
  call<{ state: State; diff: JournalDiff }>("apply", { state, ctx, baseTx: state.tx, edits });
const account = (id: string, kind: Kind, currency = "USD") => ({ op: "createAccount", id, kind, currency });
const line = (accountId: string, side: Side, amount: number | bigint, currency = "USD"): Line =>
  ({ accountId, currency, side, amount: String(amount) });
const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}`;
const post = (id: string, n: number, ...lines: Line[]) => ({ op: "post", id, date: day(n), lines });
const reverse = (entryId: string, id: string, n: number) => ({ op: "reverse", entryId, id, date: day(n) });
const explain = (state: State, accountId: string) =>
  call<{ balance: string; postings: Posting[] }>("explainBalance", { state, accountId });
const change = (key: string) => ({ element: { named: { key, namespace: "mayotray.ledger" } } });

it("discovers a zero-import guest with exactly the six ABI exports and a sparse genesis", () => {
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(WebAssembly.Module.exports(module).map(({ name }) => name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  expect(ledger.info).toEqual({
    abi: 1, schema: 1, kit: "mayotray.ledger", hooks: [],
    capabilities: [
      "accountLedger", "apply", "balanceSheet", "explainBalance", "fork",
      "incomeStatement", "init", "trialBalance", "validate",
    ],
  });
  expect(ledger.run({ op: "info", v: 1 }, { initialOutputCapacity: 1 })).toEqual({ v: 1, ok: true, value: ledger.info });
  expect(ledger.run({ op: "info", v: 1, extra: true })).toMatchObject({ code: "InvalidRequest" });
  expect(ledger.run({ op: "info", v: 2 })).toMatchObject({ code: "UnsupportedVersion" });
  expect(init()).toEqual({ accounts: [], closes: [], engine: "mayotray.ledger/1", entries: [], schema: 1, tx: "0" });
});

it("the penny that balanced: reconcile both journal amounts independently of double entry", () => {
  const { state: issued } = apply(init(),
    account("ar", "asset"), account("cash", "asset"), account("sales", "income"), account("gain", "income"),
    post("invoice", 1, line("ar", "debit", 11000), line("sales", "credit", 11000)));
  const expected = new Map([["cash", 11200n], ["gain", 200n], ["ar", 0n]]);
  for (const [cash, gain] of [[11200, 200], [11201, 201]] as const) {
    const { state } = apply(issued, post("paid", 17,
      line("cash", "debit", cash), line("ar", "credit", 11000), line("gain", "credit", gain)));
    const trial = call<Report>("trialBalance", { state });
    expect(trial.totals).toEqual([{ currency: "USD", debits: String(11000 + cash), credits: String(11000 + cash) }]);
    const variances = [...expected].map(([id, wanted]) => {
      const actual = trial.rows.find(row => row.accountId === id)!.balance;
      return { id, difference: BigInt(actual) - wanted };
    }).filter(item => item.difference !== 0n);
    expect(variances).toEqual(cash === 11200 ? [] : [{ id: "cash", difference: 1n }, { id: "gain", difference: 1n }]);
  }
});

const received = [
  account("ar", "asset"), account("cash", "asset"), account("capital", "equity"), account("interest", "income"),
  post("principal", 1, line("ar", "debit", 20000), line("capital", "credit", 20000)),
  post("payment", 17, line("cash", "debit", 10000), line("ar", "credit", 10000)),
  post("interim", 22, line("ar", "debit", 6), line("interest", "credit", 6)),
  { op: "closePeriod", through: day(22) },
];
const accrued = 20000 * (23 - 17) / 10000;
const returned = [
  reverse("payment", "returned", 23), reverse("interim", "undo-interest", 23),
  post("corrected", 23, line("ar", "debit", accrued), line("interest", "credit", accrued)),
];

it("preserves day 17 and closes day 22 before compensating the returned payment and interest on day 23", () => {
  const { state: paid } = apply(init(), ...received);
  const { state, diff } = apply(paid, ...returned);
  expect(state.entries.slice(0, 3)).toEqual(paid.entries);
  expect(explain(state, "cash").balance).toBe("0");
  const ar = explain(state, "ar");
  expect(ar.balance).toBe("20012");
  expect(ar.postings.map(row => row.entry)).toEqual(state.entries);
  expect(ar.postings.map(row => [row.entry.id, row.delta, row.balance, row.entry.reverses, row.reversedBy])).toEqual([
    ["principal", "20000", "20000", undefined, undefined],
    ["payment", "-10000", "10000", undefined, "returned"],
    ["interim", "6", "10006", undefined, "undo-interest"],
    ["returned", "10000", "20006", "payment", undefined],
    ["undo-interest", "-6", "20000", "interim", undefined],
    ["corrected", "12", "20012", undefined, undefined],
  ]);
  expect(call("accountLedger", { state, accountId: "ar" })).toEqual(ar.postings);
  expect(call<Report>("balanceSheet", { state, asOfDate: day(22) }).totals).toEqual([
    { assets: "20006", currency: "USD", earnings: "6", equity: "20000", liabilities: "0" },
  ]);
  expect(call<Report>("incomeStatement", { state, fromDate: day(23), toDate: day(23) }).totals).toEqual([
    { currency: "USD", expenses: "0", income: "6", netIncome: "6" },
  ]);
  expect(diff).toEqual({
    v: 1, baseTx: "1", tx: "2",
    changedInputs: ["entry/corrected", "entry/returned", "entry/undo-interest"].map(change),
    recomputedDependents: [
      "balance/ar", "balance/cash", "balance/interest", "balanceSheet", "incomeStatement",
      "reversedBy/interim", "reversedBy/payment", "trialBalance",
    ].map(change),
  });
  expect(() => apply(paid, reverse("payment", "too-early", 22))).toThrow("PeriodClosed");
  expect(() => apply(paid, post("late", 20, line("cash", "debit", 1), line("ar", "credit", 1)))).toThrow("PeriodClosed");
  expect(() => apply(state, reverse("payment", "again", 24))).toThrow("AlreadyReversed");
  const forged = structuredClone(state);
  for (const item of forged.entries[3]!.lines) item.amount = "20000";
  expect(() => call("validate", { state: forged })).toThrow("InvalidReversal");
  expect(() => call("transition", { state, baseTx: "2", ctx, target: paid })).toThrow("AppendOnly");
});

it("requires two independently balanced FX legs, explicit rate metadata, and correct account currencies", () => {
  const { state: chart } = apply(init(),
    account("bank", "asset"), account("clearing", "liability"),
    account("ar", "asset", "EUR"), account("bridge", "liability", "EUR"));
  const legs = post("exchange", 17,
    line("bank", "debit", 11200), line("clearing", "credit", 11200),
    line("bridge", "debit", 10000, "EUR"), line("ar", "credit", 10000, "EUR"));
  const rate = { base: "EUR", quote: "USD", numerator: "112", denominator: "100" };
  expect(() => apply(chart, legs)).toThrow("InvalidRate");
  expect(() => apply(chart, { ...legs, rate: { ...rate, denominator: "0" } })).toThrow("InvalidRate");
  expect(() => apply(chart, { ...post("net", 17,
    line("bank", "debit", 100), line("ar", "credit", 100, "EUR")), rate })).toThrow("UnbalancedEntry");
  expect(() => apply(chart, post("bad", 17, line("bank", "debit", 1), line("ar", "credit", 1)))).toThrow("CurrencyMismatch");
  const { state } = apply(chart, { ...legs, rate }, reverse("exchange", "undo", 18));
  expect(state.entries[1]!.rate).toEqual(rate);
  expect(call<Report>("trialBalance", { state, asOfDate: day(17) }).totals).toEqual([
    { currency: "EUR", debits: "10000", credits: "10000" },
    { currency: "USD", debits: "11200", credits: "11200" },
  ]);
  expect(call<Report>("trialBalance", { state }).rows.every(row => row.balance === "0")).toBe(true);
});

it("guards decimal i64 boundaries, rejects unknown accounts and preserves all-or-nothing edit indices", () => {
  const { state } = apply(init(), account("bank", "asset"), account("bank.us", "asset"), account("loan", "liability"));
  const loan = (amount: bigint) => post("draw", 1, line("bank.us", "debit", amount), line("loan", "credit", amount));
  const max = 9223372036854775807n;
  expect(explain(apply(state, loan(max)).state, "loan").balance).toBe(String(max));
  for (const amount of [0n, -1n, max + 1n]) expect(() => apply(state, loan(amount))).toThrow("InvalidAmount");
  expect(() => apply(state, post("missing", 1, line("bank", "debit", 1), line("other", "credit", 1)))).toThrow("UnknownAccount");
  expect(() => apply(state, ...Array(257).fill(loan(1n)))).toThrow("LimitExceeded");
  expect(ledger.run({
    v: 1, op: "apply", state, baseTx: "1", ctx,
    edits: [loan(1n), post("imbalanced", 2, line("bank", "debit", 1), line("loan", "credit", 2))],
  })).toEqual({ v: 1, ok: false, code: "UnbalancedEntry", details: { editIndex: 1 } });
  expect(() => apply(state, { op: "archiveAccount", accountId: "bank.us" }, loan(1n))).toThrow("ArchivedAccount");
  expect(ledger.run({ v: 1, op: "apply", state, baseTx: "0", ctx, edits: [] })).toMatchObject({
    code: "Conflict", details: { headTx: "1" },
  });
});

it("reads a full journal without pagination loss and refuses to append past its bound", () => {
  const { state } = apply(init(), account("cash", "asset"), account("sales", "income"));
  const lines = [line("cash", "debit", 1), line("sales", "credit", 1)];
  state.entries = Array.from({ length: 4096 }, (_, i) => ({ id: `sale-${i}`, date: day(1), lines }));
  expect(call("validate", { state })).toEqual({ tx: "1" });
  const result = explain(state, "cash");
  expect(result.balance).toBe("4096");
  expect(result.postings.at(-1)?.entry.id).toBe("sale-4095");
  expect(() => apply(state, post("extra", 2, ...lines))).toThrow("LimitExceeded");
  expect(() => call("validate", { state: { ...state, entries: [...state.entries, state.entries[0]] } })).toThrow("LimitExceeded");
});

it("agrees with an independent BigInt journal on 128 deterministic randomized prefixes and historical cutoffs", () => {
  let seed = 0x23beef;
  function draw(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  }
  const chart = [
    account("a", "asset"), account("b", "liability"), account("c", "equity"),
    account("d", "expense"), account("e", "income"),
  ];
  let { state } = apply(init(), ...chart.toReversed());
  type Transfer = { id: string; date: string; debit: string; credit: string; amount: bigint };
  const journal: Transfer[] = [];
  const open: Transfer[] = [];
  let reversalCount = 0;
  for (let i = 0; i < 128; i++) {
    const id = `j${i}`;
    if (open.length && draw(4) === 0) {
      const original = open.splice(draw(open.length), 1)[0]!;
      const { debit, credit, amount } = original;
      journal.push({ id, date: day(31), debit: credit, credit: debit, amount });
      state = apply(state, reverse(original.id, id, 31)).state;
      reversalCount++;
    } else {
      const d = draw(chart.length);
      const c = (d + 1 + draw(chart.length - 1)) % chart.length;
      const debit = chart[d]!.id, credit = chart[c]!.id;
      const amount = BigInt(draw(1_000_000) + 1) + (i % 9 === 0 ? 9007199254740993n : 0n);
      const n = draw(29) + 1;
      const record = { id, date: day(n), debit, credit, amount };
      journal.push(record);
      open.push(record);
      state = apply(state, post(id, n, line(debit, "debit", amount), line(credit, "credit", amount))).state;
    }
    for (const asOfDate of [day(31), day(1 + draw(29))]) {
      const subset = journal.filter(entry => entry.date <= asOfDate);
      const total = String(subset.reduce((sum, entry) => sum + entry.amount, 0n));
      const rows = chart.map(({ id: accountId, kind, currency }) => {
        const dr = subset.reduce((sum, e) => e.debit === accountId ? sum + e.amount : sum, 0n);
        const cr = subset.reduce((sum, e) => e.credit === accountId ? sum + e.amount : sum, 0n);
        const normal = kind === "asset" || kind === "expense" ? "debit" : "credit";
        return {
          accountId, kind, currency, normal, debits: String(dr), credits: String(cr),
          balance: String(normal === "debit" ? dr - cr : cr - dr),
        };
      });
      expect(call("trialBalance", { state, asOfDate })).toEqual({
        rows, totals: [{ currency: "USD", debits: total, credits: total }], tx: String(i + 2),
      });
    }
  }
  expect(reversalCount).toBeGreaterThan(20);
  expect(state.entries).toHaveLength(128);
}, 30_000);

const kit: Kit<State, object, JournalDiff> = {
  init: ({ ctx }) => call("init", { ctx }),
  validate: input => call("validate", input),
  apply: input => call("apply", input),
  fork: input => call("fork", input),
  transition: input => call("transition", input),
  toRows({ accounts, entries, closes, ...meta }) {
    const rows = [{ relation: "meta", key: "0", body: canonical(meta) }];
    for (const [relation, items] of Object.entries({ accounts, entries, closes })) {
      for (const [i, item] of items.entries()) {
        rows.push({ relation, key: canonical(String(i).padStart(4, "0")), body: canonical(item) });
      }
    }
    return rows;
  },
  fromRows(rows) {
    const meta = parseCanonical(rows.find(row => row.relation === "meta")!.body) as Pick<State, "engine" | "schema" | "tx">;
    const values = <T>(name: string) => rows.filter(row => row.relation === name).map(row => parseCanonical(row.body) as T);
    return {
      ...meta, accounts: values<Account>("accounts"),
      closes: values<State["closes"][number]>("closes"), entries: values<Entry>("entries"),
    };
  },
};

it("replays through mayotray.brain after restart, preserving receipts, immutable entry rows and past revisions", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")))));
  const doc = "mayotray.ledger/customer";
  const open = (storage: MemoryStorage) => createDurableHost({
    engine: "mayotray.ledger/1", build: "ledger-test", tier: "ledger", doc, actor: "bookkeeper",
    kit, brain, storage, authorize: () => true, sampleContext: () => ctx,
  });
  const storage = new MemoryStorage();
  const live = open(storage);
  await live.create({ requestId: "create" });
  await live.apply({ requestId: "received", baseTx: "0", edits: received });
  const original = await live.read();
  const command = { requestId: "returned", baseTx: "1", edits: returned };
  const receipt = await live.apply(command);
  const bytes = storage.exportBytes();
  const recovered = MemoryStorage.importBytes(bytes);
  const restarted = open(recovered);
  expect(await restarted.apply(command)).toBe(receipt);
  expect(await restarted.read({ at: "1" })).toEqual(original);
  const current = await restarted.read();
  expect(current.revision).toEqual(await live.head());
  expect(explain(current.state, "ar").balance).toBe("20012");
  const tail = await recovered.range(doc, "0", "2");
  const added = tail[1]!.patch.filter(change => change.relation === "entries");
  expect(added.map(row => row.before)).toEqual([null, null, null]);
  expect(added.map(row => parseCanonical(row.after!))).toEqual(current.state.entries.slice(3));
  const changes = await restarted.changesSince({ tx: "1" });
  expect(changes.changes[0]!.diff.recomputedDependents).toContainEqual(change("balance/ar"));
  let state = init();
  for (const item of tail) {
    const operation = parseCanonical(item.operation) as { edits: object[] };
    const replayed = apply(state, ...operation.edits);
    expect(canonical(replayed.diff)).toBe(item.diff);
    expect(replayed.state).toEqual((await restarted.read({ at: item.revision.tx })).state);
    state = replayed.state;
  }
  await expect(restarted.revertTo({ requestId: "erase", baseTx: "2", tx: "1" })).rejects.toMatchObject({ code: "AppendOnly" });
  expect(recovered.exportBytes()).toEqual(bytes);
  await restarted.fork({ requestId: "branch", at: "1", target: `${doc}/branch` });
  expect(await recovered.head(`${doc}/branch`)).toMatchObject({ tx: "0" });
  expect(await restarted.head()).toEqual(current.revision);
});
