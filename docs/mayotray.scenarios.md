# Application history, simulation and color

These results use synthetic data. The tests drive the public SDKs and the compiled Wasm engines.

## What did I highlight in yellow last week?

Alex asks on December 31, 2026 in New York. The previous week starts December 21 at midnight and ends December 28 at midnight, exclusive.

**Four gestures touched four distinct targets five times.** One gesture covered two targets. One target was highlighted twice.

| Workbook | Original | Current | Evidence |
|---|---|---|---|
| Receivables | Open!B8 | Open!B23, green | a1 |
| Receivables | Open!B9 | Open!B24, cleared | a1, a4 |
| Calls | Plan!D7 | Plan!D7, yellow | a5 |
| Renewals | January!A9 | Deleted | a8 |

The review lens outlines three surviving targets. The deleted target has a historical reference.
Opening the lens leaves every workbook head unchanged.
Renewals began recording on December 23. The first two days of coverage are missing.
Revoking access removes the Renewals result and the coverage gap for that source.

The [fixture](mayotray.palette.example.json) supplies stable IDs, locators and deletion evidence.
The application writes companion cells and Palette metadata together in real Sheet commits.
The test does not infer actor identity from an imported file or simulate a spreadsheet UI.

## What was still yellow on Wednesday?

A retroactive History tag pins each workbook through December 23 at 17:00 UTC.
The second receivable was yellow at Open!B9. It is now cleared at Open!B24.
The December 25 renewal highlight is absent from the Wednesday view.
Each pin bounds its own retained journal. The application supplies locations for the requested date.

## Which customers still owe us money, have no recorded call since the flag, and renew next month?

Three surviving targets have explicit Link paths to North. The fourth remains unresolved.
The last qualifying highlight was December 23 at 14:00 UTC. A call on December 22 precedes that cutoff.
The January 10 forecast line qualifies once, even though the input repeats it.

| Customer | Renewal | Outstanding USD | Outstanding EUR |
|---|---|---:|---:|
| North | January 10, 2027 | 162.50 | 5.00 |

The supplied invoice snapshot repeats the USD 125.00 invoice. The other USD invoice contributes 37.50.
The query deduplicates by invoice ID and keeps currencies separate.
Removing call coverage moves North to the incomplete list. Adding a December 24 call excludes North.

The [Palette tests](../packages/conformance/test/palette-recall.test.mjs) use an actual Link registry.
The host supplies invoice, call and renewal records as authorized fixture data. No live business records were queried.

## Whose payment amount changed during week 36?

The spreadsheet stores one amount per customer. The test projects a stable customer ID onto that cell.

| Date in 2026, UTC | Amount | In week 36 |
|---|---:|---|
| August 30 | 20 | Baseline |
| August 31 | 40 | Yes |
| September 6 | 20 | Yes |
| September 7 | 60 | No |

The endpoint difference is empty. The transition scan finds both changes.
The sheet supplies no rule for payment status or actual payment date.

## What did we edit in ten minutes while modeling 2024?

The host recorded two edits between 14:00 and 14:10 UTC on January 1, 2026.
The model moved to March 31, 2024 and then returned to January 1, 2024.
The 14:06 recording cutoff yields 100. At 14:10 both modeled segments qualify.
Choosing the second segment yields 200. A rewind leaves the earlier commits intact.

## Can we restore unrelated applications?

A Sheet at transaction zero and a Table at transaction one share a tag without a Link.
History stages both destinations in a new MemoryStorage.
A denied destination prevents publication. Editing a successful fork leaves the source unchanged.
A separate test restores two tagged workbooks after one source compacts its journal.
The [History and TimeTravel tests](../packages/conformance/test/history-timetravel.test.ts) also exercise clock rollback, replay, fractional rates, daylight saving and retry behavior.

## What would this selection return at three different times?

The [test](../packages/conformance/test/independent-state.test.ts) saves a declaration in a Brain-backed Table.
A Palette lens pins the original declaration. The evaluator compares literal text in column A of the first sheet.
The declaration contains a label, evaluator version and comparison value. The row ID stays fixed.

| Declaration | Sheet tx 1 | Sheet tx 2 | Sheet tx 3 |
|---|---|---|---|
| 1 · Unpaid · equals `due` | A1 | A1, A2 | Empty |
| 2 · Review · equals `due` | A1 | A1, A2 | Empty |
| 3 · Review · equals `paid` | A2 | Empty | A1, A2 |

Sheet transaction 4 did not exist and returned `NoMatch`.
Editing the sheet left the declaration pin unchanged. Renaming and revising the rule left the sheet pin unchanged.
Evaluation wrote no matches or counts. A mismatched commit pin failed.

## What changed while the workbook stayed still?

| Tag | Sheet tx | Palette tx | Link tx |
|---|---:|---:|---:|
| Before | 0 | 1 · yellow, Invoice review | 1 · enabled |
| After | 0 | 3 · green, Call today | 2 · disabled |

An intermediate read recovered the new name with the old yellow swatch.
A fork of the first tag recovered the original lens and enabled relationship without creating the destination customer document.
A separate delivery test simulated a lost reply after the customer workbook committed.
The retry returned the original receipt. The two workbooks kept identical pins throughout the retry.
With the earlier registry, Link reported an unsettled delivery. With the later acknowledgment, it reported settlement.
Replaying those registry edits reproduced the final state. In-place cursor rewind failed with `ForkRequired`.

## Run the scenarios

1. Install dependencies with `pnpm install --frozen-lockfile`.
2. Build the workspace with `pnpm build`.
3. Run the three scenario suites.

```sh
pnpm exec vitest run packages/conformance/test/history-timetravel.test.ts packages/conformance/test/palette-recall.test.mjs packages/conformance/test/independent-state.test.ts
```
