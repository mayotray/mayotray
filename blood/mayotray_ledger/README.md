# mayotray.ledger

An append-only, double-entry journal. The caller chooses recognition dates, account
classifications, FX and interest policy. The engine validates those instructions;
it does not pull rates, round, calculate interest, close income into equity, or
invent balancing lines. Both Blood packages have `caps: []`.

## Record, reverse, explain

Use `init()` in Blood, or send `init` with a v1 context to `mayotray_run`. Pass the
returned snapshot as `state` and its decimal `tx` as `baseTx` to `apply`. Edits
run in order and commit atomically. For example, on a fresh ledger:

```json
[
  {"op":"createAccount","id":"cash","kind":"asset","currency":"USD"},
  {"op":"createAccount","id":"ar","kind":"asset","currency":"USD"},
  {"op":"createAccount","id":"sales","kind":"income","currency":"USD"},
  {"op":"createAccount","id":"gain","kind":"income","currency":"USD"},
  {"op":"post","id":"invoice","date":"2026-01-01","lines":[
    {"accountId":"ar","amount":"11000","currency":"USD","side":"debit"},
    {"accountId":"sales","amount":"11000","currency":"USD","side":"credit"}
  ]},
  {"op":"post","id":"payment","date":"2026-01-17","lines":[
    {"accountId":"cash","amount":"11200","currency":"USD","side":"debit"},
    {"accountId":"ar","amount":"11000","currency":"USD","side":"credit"},
    {"accountId":"gain","amount":"200","currency":"USD","side":"credit"}
  ]},
  {"op":"closePeriod","through":"2026-01-22"},
  {"op":"reverse","entryId":"payment","id":"returned","date":"2026-01-23"}
]
```

`explainBalance` with `accountId: "cash"` returns its normal side, balance `"0"`
and both complete entries with signed deltas, running balances, `reverses` and
`reversedBy`. `accountLedger` returns just those postings. Order is effective
date, then append order. Multiple lines on one account contribute to one posting.
Entry IDs are unique. Only `reverse` can link a counter-entry: it copies the
original lines in order with sides swapped, preserves any rate and cannot predate
the original. Each entry can be reversed once, including a counter-entry.
There is no journal replacement operation: `transition` refuses `AppendOnly`,
and `fork` copies the full validated history at local tx `"0"`.

## Rules and reads

- Account IDs are case-sensitive hierarchical codes, e.g. `1000.bank`. Create
  the parent first; each child inherits its kind and currency constraints.
  Posting and reporting are per exact code, not rolled up into ancestors.
  Assets and expenses are debit-normal; liabilities, equity and income are
  credit-normal. `archiveAccount` takes `accountId`. An absent `archivedAt`
  means active. Archive blocks new direct postings, not linked reversals.
- All dates are Gregorian `YYYY-MM-DD`. Period locks only advance. The journal
  stores each cutoff and archive at the number of entries then posted, so
  validation can enforce these rules on replay without rejecting earlier entries.
  Snapshots alone are not tamper evidence; authenticate the revision in the host.
- Positive minor-unit `i64` amounts are canonical decimal **strings** on the wire.
  Each line must match the account's three-letter uppercase currency. Every
  currency must balance separately. For a two-currency settlement, post clearing
  lines in both currencies and supply e.g. `rate: {base:"EUR", quote:"USD",
  numerator:"112", denominator:"100"}` (quote minor units per base minor unit).
  Both terms must be positive. Base debits × numerator must equal quote debits
  × denominator exactly, without rounding. The host supplies the economic rate
  and books any rounding adjustments separately. Split larger currency sets
  into separate entries.
- `trialBalance` returns per-account debit/credit turnover and normal-signed net,
  plus gross debit/credit totals per currency. `balanceSheet` separates assets,
  liabilities, booked equity and cumulative earnings. Both accept an optional
  inclusive `asOfDate`. `incomeStatement` uses inclusive `fromDate` and `toDate`.
  Rows include zero and archived accounts in code order; totals use currency
  order. Use historical host revisions to see the chart as it existed then.
- Snapshots store only chart, closes, entries and version fields. The v1 diff
  emits sorted, unique `mayotray.link` named elements in namespace
  `mayotray.ledger`: inputs `account/<id>`, `entry/<id>`, `closedThrough`;
  dependents `balance/<id>` (including ledger and explanation), `reversedBy/<id>`,
  `trialBalance`, `balanceSheet`, `incomeStatement`.

## Bounds and verification

At most 1,024 accounts, 4,096 entries, 64 lines per entry, 1,024 closes, 256
edits per batch and 2 MiB per canonical snapshot. IDs use 1–64 ASCII letters,
digits, `_`, `-` and nonempty dot-separated segments. Gross lifetime debit
turnover per currency (including reversals) must fit `i64`, keeping every
historical subset and report in range. Crossing a bound returns `LimitExceeded`
without changing the input. Plan capacity for corrections.

See `journal_tests.blood` and `packages/host/test/ledger.test.ts` for two
independent checks that trial balance alone cannot supply: a one-cent overstatement
of both cash and gain, and six days of interest on a returned payment. The host
test also compares 128 randomized prefixes against a BigInt model, builds
`mayotray.ledger_wasm` in isolation, and replays the journal with `mayotray.brain`.
