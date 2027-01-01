# mayotray.timetravel

**Specification and implementation status**

The [SDK](../packages/timetravel) accepts explicit elapsed time, applies checked Blood time arithmetic, and supplies an execution context plus revision tags. The [tests](../packages/conformance/test/history-timetravel.test.ts) include a civil-day advance using a pinned Calendar TZif snapshot.
The local driver retains receipts in memory. `createDurableTimeTravel` persists clock state, command inputs and receipts in one Brain document. The [session tests](../packages/conformance/test/kv-session.test.ts) cover retries after restart and sealed replay. Live time sampling, coordination across applications and queue persistence remain host responsibilities.

mayotray.timetravel controls the present that applications experience. A person can spend ten minutes today editing a model of 2024, pause it at quarter close, and run two independent scenarios from that point.

A normal tool accepts its usual execution context. TimeTravel is optional. Its smallest use is a single application with a manually controlled clock. History adds restore and comparison across documents. Link adds reactive behavior.

## One example, two clocks

| Host observation | Modeled date | Operation |
|---|---|---|
| 14:00 | January 1, 2024 | Open the starting inventory |
| 14:02 | January 15, 2024 | Receive stock |
| 14:05 | March 31, 2024 | Pause at close |
| 14:08 | March 31, 2024 | Correct the expense estimate |
| 14:10 | April 1, 2024 | Advance one calendar day |

At 14:10, “What did I edit in the last five minutes?” uses the recording clock. “What changed in March?” can use the modeled timeline. “What did we think March expenses were at 14:06?” restricts the recorded revisions before evaluating the modeled question.

A business fact has its own effective date when the application provides one. An April 1 edit can correct a February invoice. The model clock alone cannot establish the invoice date.

## Reuse the clock services

| Existing capability | Use |
|---|---|
| Blood `std.sys.Clock.wall()` | Sample UTC recording time in a native host. Keep this service outside the modeled execution scope. |
| Blood `std.sys.Clock.now()` | Measure elapsed time from a monotonic source during a running session. Its origin is local. |
| Blood `std.time` | Timestamp, duration, civil date and calendar operations |
| Blood `time.TimeZone` | Resolve named zones, gaps and repeated local times using a pinned timezone database |
| Blood `std.sim.SimClock` and `std.sim.ClockCtrl` | Drive deterministic native execution, explicit advances and clock-jump tests |
| [Host execution context](../packages/host/src/types.ts) | Supply `clockMs`, `seed`, `timeZone` and `tzVersion` to existing engines |
| [Brain recording evidence](../packages/brain/README.md) | Keep the host recording timestamp independent of the modeled sample |

The core accepts explicit input values. A zero-import Wasm module never reads the machine clock. A native adapter can install Blood's simulation layer inside a bounded operation. Keep automatic stepping on reads disabled. An extra call to inspect the time must never change the outcome.

Blood's virtual sleep can advance its virtual clock. The shared model advances only through authorized transitions. A participant's local wait cannot silently move the shared environment.

## State and units

A clock has a stable ID. A run identifies one scenario. A segment identifies one forward progression within a run. The optional durable representation is an ordinary Brain document.

| Field | Meaning |
|---|---|
| `clockId`, `runId`, `segmentId` | Identity for sharing, branching and resolving repeated instants |
| `positionMs` | Signed Unix milliseconds for the current modeled instant |
| `mode` | Paused for manual control, or running |
| `rate` | Positive rational modeled elapsed time per host elapsed time |
| `remainder` | Fractional progress retained between advances |
| `timeZone`, `tzVersion` | Named zone and the rules used by civil calendar operations |
| `step` | Strictly increasing transition sequence within a run |
| `parent` | Optional source run, segment, step and recovery reference |

Use canonical integer strings across the wire and checked integer arithmetic. Reject overflow without changing state. Convert Blood nanoseconds to milliseconds at explicit boundaries. Preserve fractional progress across ticks so one hundred small advances equal one combined advance at the same rate. Require an explicit mapping from custom units such as turns to calendar instants before supplying `clockMs`.

The live monotonic anchor belongs to the driver session. Never persist it as an absolute timestamp or compare it across machines. Importing a sample into a local driver pauses it. A hosted document opens at its committed position and mode. A running clock stays still until a tick or pause supplies elapsed time. Use zero elapsed time to pause after restart without catch-up.

## Transitions

| Operation | Behavior |
|---|---|
| `create` | Establish a modeled instant, zone and run. Start paused. |
| `sample` | Return the committed position and step. Pure and repeatable. |
| `advanceBy` | Add a nonnegative elapsed duration. |
| `advanceTo` | Move to an equal or later instant in this segment. |
| `advanceCalendar` | Apply calendar units using the selected timezone rules. |
| `play` | Set a positive rational rate and start a new monotonic sampling interval. |
| `tick` | Consume explicit elapsed input while running and commit the resulting position. |
| `pause` | Account for the last elapsed interval once and freeze the position. |
| `nextEvent` | Ask a supplied event source for the earliest pending event and advance to it. |
| `seek` | Set the modeled position while paused. A backward seek starts a new segment. |
| `fork` | Start an independent paused run at a selected step. Preserve source lineage. |

To change the rate, pause with the remaining elapsed time and play at the new rate. A tick while paused cannot advance time. A manual advance while running requires pausing first. A forward jump reports any crossed event boundaries. If no event source is configured, a clock-only advance makes no claim that intermediate business operations ran.

For elapsed time, one day is exactly 86,400,000 milliseconds. For a calendar day, preserve local civil time under the pinned rules. Reject ambiguous or nonexistent targets until the caller provides a policy for the fold or gap. A date-only instruction must state the zone and time of day.

### Execution in multiple applications

The host samples once per logical step. It supplies the same modeled instant to each participating operation. Each application retains its own seed and other inputs unless a scenario explicitly fixes them. The host records a step reference beside the operation, outside the strict engine context. Clocks with equal numeric positions can still represent different runs.

A driver uses an expected prior step and a request ID. Duplicate deliveries return the original result. Competing writers receive a conflict. A stale driver cannot advance a resumed session.

An ordinary application sees the new time on its next operation. If immediate recalculation is required, the host sends an explicit application command. A clock transition alone cannot update spreadsheet formulas, trigger payroll or send notifications. Link may deliver a declared recalculation command to selected consumers. Clock reads never trigger another tick.

If a participant fails, keep the completed receipts and label the step incomplete. Retry only missing operations. A shared clock does not guarantee atomic commits across applications. A durable recovery point requires the participating documents and clock to identify a completed step.

### Event-driven execution

Order pending events by modeled instant, explicit priority and stable event ID. Execute events at the current instant before advancing beyond them. If an event schedules another event for the same instant, process it in the next pass. Bound the number of passes and events per step. Report a stalled run with pending event IDs instead of skipping them.

Keep simulated outputs isolated by default. External effects, including emails, payments and writes into live systems, require separate host authorization. Replaying a recorded run cannot silently repeat a live effect.

## Rewinding and forking

**Moving the clock changes what time the next operation sees. Restoring a model also changes its data.** Distinguish these actions in the API and user interface.

- A backward seek preserves the application data and begins a new clock segment. It does not undo transactions.
- A clock-only fork creates another clock. It makes no copies of application documents.
- A scenario fork uses [History](mayotray.history.md) to recover the selected application pins, clock, event queue and required relationships into independent instances.
- Restoring an exact run requires recorded steps, original contexts and preserved inputs. Missing evidence limits the result to the available state.

For a March close comparison, tag the completed step. Create two forks from that tag. Keep one paused and advance the other into April. Compare their balances by modeled date, recording cutoff or exact step. Source pins and source clocks remain unchanged.

## Acceptance scenarios and deployment requirements

- A spreadsheet can operate without TimeTravel, History or Link. A standalone manual clock needs none of them.
- Repeated sampling and a paused hour produce no model changes.
- At a rate of 86,400 to 1, one elapsed second advances one modeled day.
- Replaying the same elapsed inputs produces identical positions on native and Wasm targets.
- A host rollback holds the recording timestamp. A simulated rewind starts a segment. Neither changes the other's clock.
- A ten-minute real-time query finds work in a model dated two years earlier.
- The same modeled instant occurs in two segments. History requires disambiguation.
- A calendar day across daylight saving differs from a fixed 24-hour advance when the zone changes offset.
- A failed step retries without double delivery. A cycle of immediate events stops at the configured limit.
- Two forks can advance at different rates with independent queues and no live side effects.
