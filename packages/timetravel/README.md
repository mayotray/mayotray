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

Every in-memory driver starts paused. Supply elapsed milliseconds from one monotonic session.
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

## Clock document

```ts
import { createDurableTimeTravel } from "@mayotray/timetravel"

const clock = session.open("clock", createDurableTimeTravel, { wasm: loadTimetravelWasm() })
await clock.create({ requestId: "start", origin: {
  clockId: "close", runId: "baseline", positionMs: "1704067200000",
  timeZone: "UTC", tzVersion: "2026e"
} })
const request = { requestId: "day-1", expectedStep: "0",
  command: { op: "advanceBy", elapsedMs: "86400000" } } as const
const { clock: current, crossed } = await clock.send(request)
const original = await clock.sample("0")
```

Use a persistent Host session to reopen the same document. Each Brain transaction equals one step.
Retry the complete request to retrieve its original result while the receipt is retained.
Durable events have exactly `id`, `atMs` and `priority`. Retries verify the command, clock and crossings against
the commit header in the retained journal, or the header saved with the receipt below the compaction floor.
Protect the receipt store: a digest check cannot authenticate a rewritten store.
The stored mode survives a restart. Only explicit commands move time.
Use a backward seek to start a new segment. A fork uses the destination ID for a new paused run.

For a civil day, compute `calendarSample` with a trusted Calendar adapter before sending the command.

```ts
const command = { op: "advanceCalendar", days: 1 } as const
const travel = createTimeTravel({ wasm: loadTimetravelWasm(), calendar })
const calendarSample = travel.sampleCalendar(current, command)
await clock.send({ requestId: "day-2", expectedStep: current.step, command, calendarSample })
```

Replay uses the recorded target and timezone version. The host must verify the calendar source before accepting the sample.

## Trust Boundary

The host owns recording time, elapsed input, zone data, event queues, authorization and durable delivery.
Importing a clock into the in-memory driver pauses it and starts with empty receipts.
The clock never delivers a payment, notification or workbook edit on its own.
