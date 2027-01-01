# @mayotray/timetravel

This primitive drives reproducible application clocks and forks modeled timelines.

```sh
npm install @mayotray/timetravel
blood pkg add --path blood/mayotray_timetravel --name mayotray.timetravel github:mayotray/mayotray@v0.3.0
```

## Example

```ts
import { createTimeTravel } from "@mayotray/timetravel"
import { loadTimetravelWasm } from "@mayotray/timetravel/node"

const time = createTimeTravel({ wasm: loadTimetravelWasm() })
const driver = time.driver(time.create({
  clockId: "close", runId: "baseline", positionMs: "1704067200000",
  timeZone: "UTC", tzVersion: "2026e"
}))
driver.send({ requestId: "first-day", expectedStep: "0",
  command: { op: "advanceBy", elapsedMs: "86400000" } })
const sample = driver.sample()
await book.apply({ requestId: "edit", baseTx: "0", edits, ...time.execution(sample, "7") })
```

Every driver starts paused. Supply elapsed milliseconds from one monotonic session.
Pause with the last elapsed duration before changing the rate.
`advanceTo` at the displayed millisecond and events due there preserve the
fractional carry. An explicit `seek` to that integer discards a nonzero
fraction and counts as a rewind.
Seeking backwards starts a segment. Forking starts a paused run.
Both preserve application data. History can copy the data separately.

Blood checks scaling and timestamp arithmetic. The supported position range is ±9223372036854 milliseconds.
Use a calendar adapter with matching timezone rules for civil days.
Bind its `scheduleNextAfterCompletion` to a pinned @mayotray/calendar state.
The CLI supports `mayotray inspect --kind timetravel` with the five decimal string fields in tools.json.

## Trust Boundary

The host owns recording time, elapsed input, zone data, event queues, authorization and durable delivery.
Each driver retains request receipts in memory. A restart pauses a running clock.
Use a host transaction to persist steps and receipts across processes.
The clock never delivers a payment, notification or workbook edit on its own.
