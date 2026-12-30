# Calendar + Sheet: Lakeside mobile bike service

A Chicago bike service team has one assessment bay, two employees and a contractor on call. It sells fleet safety assessments. Book Northside's visit, see what it earns after direct labor, then compare two ways to handle a third client without editing the live roster.

## Run it

From the repository root, with Node 24, Bun 1.4, the workspace's pinned pnpm, Blood 0.0.28, `clang` and `wasm-ld`:

```sh
pnpm install --frozen-lockfile
pnpm --filter @mayotray/example-calendar-sheet-ops... build
node examples/calendar-sheet-ops/dist/cli.js --out /tmp/lakeside-node > /tmp/lakeside-node.json
bun examples/calendar-sheet-ops/dist/cli.js --out /tmp/lakeside-bun > /tmp/lakeside-bun.json
cmp /tmp/lakeside-node.json /tmp/lakeside-bun.json
diff -r /tmp/lakeside-node /tmp/lakeside-bun
```

The CLI writes the report to stdout. Omit `--out` to skip writing files. `runScenario()` in `src/run.ts` returns the JSON-safe `{ report, artifacts }` used by the CLI. The example is offline after build and uses no ambient clock, system tzdb, network, provider, or persistent database.

## Follow a booking into the books

1. **Model staffed hours and availability in Calendar.** The March 13–16, 2027 reporting window includes Chicago's spring-forward Sunday. Opening hours and employee day shifts recur at 08:00–12:00 local; 08:00 moves from 14:00Z Saturday to 13:00Z Sunday. A separate recurring battery safety check at 02:30 local uses `gap: "shift"`, so on Sunday its nominal 02:30 becomes 03:30 CDT (08:30Z) with one elapsed hour paid. Monday is a site blackout: recurrence exceptions remove open hours and day shifts, and a named holiday set gives `proposeSlots` zero feasible candidates even when asked for that date directly. The embedded Chicago TZif is the public-domain IANA tzdata **2026f** fixture, built with `zic -b slim -r @1798761600/@1830297600`; it is not a full timezone history.
2. **Rank, preview, then accept.** Intersect Sunday opening hours with the lead mechanic's shift and leave the first hour for setup. At 09:00 the optional assistant has a tentative supplier hold, reducing her configured acceptance from 850,000 to 340,000 ppm. At 10:00 the required score is still 950,000 ppm, but the optional score is higher. The fleet bay fits two; the single-person workstand does not. Apply the top proposal through `branchAt().withEdits()`, check for zero new conflicts, then accept against the same base transaction. The committed snapshot must match the preview digest. The probabilities are configured ranking inputs, not predictions or attendance records.
3. **Deliver the exact Calendar revision to Sheet.** The host projects an aggregate from the changed Calendar transaction: scheduled staff minutes, weekend employee minutes, contractor minutes, booked lead minutes, confirmed slots and open days. Link plans a push from the named `calendar/studio-window` selector to `Sheet1!B2:B7`. The host's versioned mapping validates the integer scalars and writes the complete range in one Sheet commit under Link's request ID. Only then does it acknowledge delivery with the source and target revisions. The target Commit Header is `derived`, cites the exact Calendar commit digest, and chains to the previous Sheet commit. Link handles planning and acknowledgement; the host owns aggregation, units and authority to write. This is an in-process delivery example, not a cross-document atomic commit or durable outbox.
4. **Recalculate and check the workbook.** Sheet owns the formulas, including utilization (confirmed lead-mechanic minutes ÷ scheduled staff minutes), labor (regular $30/hour, weekend $45/hour, contractor $60/hour), projected revenue ($700 per confirmed assessment), and gross margin (revenue less modeled roster labor). Each job produces one billable lead assignment; the optional assistant and the bay are not extra sales. All amounts are USD cents and rates are basis points (100 basis points = 1 percentage point). This model excludes overhead, refunds, walk-in revenue and cash collection.

## Compare staffing without promoting a plan

The two `ExecutableSlice`s start just before the booking/bookkeeping pair. `createDurableCalendar` and `createWorkbook` both receive `compileBuild` modules and set `requireBuild: true`. Their `reexecute` methods verify both endpoints against trusted pins and reuse the same journal kits that wrote the commits. The replayed endpoints anchor `branchAt` for **both Calendar and Sheet**. Each alternative uses the same Link selector and mapping to feed a detached Sheet continuation; it never publishes a live commit or acknowledges a speculative delivery.

| Case | Staff hours | Visits | Utilization | Labor | Revenue | Gross margin | New conflicts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Initial roster | 26 | 1 | 3.85% | $1,050 | $700 | −$350 | — |
| Live: accept Northside | 26 | 2 | 7.69% | $1,050 | $1,400 | $350 | 0 |
| Add a contractor Sunday | 28 | 3 | 10.71% | $1,170 | $2,100 | $930 | 0 |
| Trim Tuesday assistant shift | 22 | 3 | 13.64% | $930 | $2,100 | $1,170 | 1 hard |

**Choose the contractor if you take the third job.** The cheaper Tuesday plan's projected margin is not realizable as scheduled: the lead mechanic is already committed to receiving parts. The run asserts the conflict, both live commit pins and the unchanged Link cursor after the comparisons.

`--out` writes **`schedule.ics`** with concrete UTC events and no recurrence rules. The run checks the accepted booking, shifted safety check, blackout and event count. It writes **`workbook.json`**, the native Sheet snapshot, and **`workbook.xlsx`**, exported by the headless `@mayotray/sheet/xlsx` codec. The JSON bytes match the pinned state digest; the XLSX import matches that same snapshot, including formulas and their cached results. Neither workbook contains speculative alternatives.
