# @mayotray/queue

Experimental **primitive** for support desks, intake, approvals, triage and review. One deterministic queue routes by skill and available capacity. Its clocks accept integer active intervals, not date rules. No timers, background workers or ambient time.

## Install

```sh
pnpm add @mayotray/queue
# or
npm install @mayotray/queue
```

## Assign a case, then wait for the customer

```ts
import { createQueue } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";

const kit = createQueue({ wasm: loadQueueWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({
  ctx,
  agents: [{ id: "a", skills: ["returns"], active: true, maxConcurrent: 1 }],
  calendars: [{ id: "shift", intervals: [{ startMs: 0, endMs: 30 }, { startMs: 90, endMs: 150 }] }],
  policies: [{ id: "desk", calendarId: "shift", firstResponseTargetMs: 10,
    resolutionTargetMs: 40, escalationThresholdsBps: [5000, 8000, 10000] }],
  items: [{ id: "case", priority: 2, createdAtMs: 0, requiredSkills: ["returns"], slaPolicyId: "desk" }],
});
const policy = { mode: "least_loaded" } as const;
const plan = kit.dispatch({ state, atMs: 1, policy });
const { state: paused, diff } = kit.apply({ state, baseTx: state.tx, ctx, edits: [
  { op: "dispatch", atMs: 1, policy },
  { op: "respond", itemId: "case", atMs: 5 },
  { op: "pauseSla", itemId: "case", atMs: 15, reason: "Awaiting shipping label" },
] });
const { state: resumed } = kit.resumeSla({ state: paused, baseTx: paused.tx, ctx, itemId: "case", atMs: 95 });
const { resolution } = kit.sla({ state: resumed, itemId: "case", asOfMs: 105 });
// 25 active ms elapsed, 15 remaining; due at 120, escalationBps 5000.
const report = kit.metrics({ state: resumed, asOfMs: 105 });
```

`dispatch` is a read-only plan. Commit the **same** dispatch as an edit against its `baseTx` to assign work and advance the round-robin cursor. An atomic batch also accepts `upsertAgent`, `upsertCalendar`, `upsertPolicy`, `enqueue`, `reassign`, `respond`, `pauseSla`, `resumeSla`, `complete`, `cancel` and `reopen`. `pauseSla`, `resumeSla`, `reassign` and `reopen` have single-edit SDK shortcuts. A rejected batch leaves the previous snapshot unchanged.

## Routing and lifecycle

- `fifo`, `least_loaded` and `round_robin` order eligible queued items by `createdAtMs`, then ASCII ID. `priority` first orders by descending signed priority. `priority_with_aging` adds `floor(activeWaitMs / agingStepMs) * agingBoost` with checked i64 arithmetic; both settings must be positive. Active wait starts at opening, uses the item's calendar or continuous time without a policy, and never counts future arrivals.
- An active agent must have **all** required skills and free capacity. Default selection uses the first matching agent by ID. Round robin starts after the last successful round-robin agent, skipping unavailable agents. Least loaded minimizes `activeLoad / (maxConcurrent * weight)` by cross multiplication, then count, then ID. Weight defaults to 1 and never increases capacity. Planning is greedy; it returns `NoActiveAgents`, `NoMatchingSkill` or `AllAgentsAtCapacity` for each eligible item it cannot assign.
- Assignment isn't a customer response. `respond` stops the first clock once; `complete` records an implicit response if necessary. Pausing an assigned item releases its slot while retaining the agent. `reassign({ itemId, agentId, atMs })` transfers assigned or paused work to a different active, qualified agent with free capacity. It preserves first assignment time and SLA state and does not advance the round-robin cursor. A paused transfer does not reserve a slot: `resumeSla` checks the current agent's capacity again. Assigned or paused work can complete or cancel; queued work can also cancel.
- Reopening a terminal item queues it with the original `createdAtMs` and a new `openedAtMs`. The default `resetSla: true` starts fresh clocks. With `resetSla: false`, a policy-bound item keeps its prior response and active time; the closed interval is recorded as a pause and does not accrue. Routing age and wait to assignment still start at the new opening. Read earlier closed cycles through history.
- Supply nondecreasing action times. Use a historical snapshot for queries before its latest lifecycle event. Policy and calendar upserts recalculate live clocks but never change the clocks or attainment recorded in `closedSla` at completion. Older snapshots without `closedSla` remain readable; the first successful `apply` freezes legacy completions against the terms in its input snapshot, before processing any edits.

## Clocks and metrics

Project business hours, holidays, solar daylight, rosters or custom calendars into sorted, disjoint `[startMs, endMs)` intervals. Adjacent intervals are valid. Only intersections with non-paused spans count. `dueAtMs` is the earliest instant the target accrues, including a window end. It is `null` if the horizon runs out (`horizonExhausted: true`) or an open pause blocks projection (`horizonExhausted: false`). An already reached deadline is retained. A stopped clock projects from its stop ignoring subsequent pauses. At the target, `breached` becomes true; remaining time floors at zero. `escalationBps` is the highest reached threshold, or `null`. Tiers are strictly increasing integers in 1..10,000.

`metrics` excludes cancellations and future arrivals. Depth counts queued work, once per priority and once per required skill. Utilization is floor of active assignments × 10,000 / capacity. Both SLA summaries classify policy-bound work as breached, met (stopped before target), at risk (running or paused past a tier), or pending. Attainment is floor of met × 10,000 / (met + breached), `null` without outcomes. Nearest-rank p50/p95 use active time to assignment for assigned-ever cases and active time to completion for completed cases; empty samples return `null`. Without a policy, active time is continuous less pauses.

## Integration

The browser/Worker root accepts bytes or a compiled module. Resolve `queueWasmUrl` or bundle `@mayotray/queue/wasm/queue.wasm`; only `/node` reads files. `@mayotray/queue/tools.json` describes paged snapshot and verified-history calls. CLI: `inspect`, `audit --time MS`, `trace --target ITEM`, `impact --target POLICY` and `preview --set EDIT_JSON`. Audit reports breached clocks. Without `--time` the CLI uses the later of context time and recorded lifecycle events.

`createDurableQueue({ wasm, store })` forwards durable host options, including build pins, archive and replay. Use `compileBuild(bytes)` with `requireBuild: true`. Create an empty queue, then `apply` configuration and intake edits. Reads accept historical `at` transactions. `toRows`/`fromRows` store one canonical row per entity plus metadata; validate untrusted reconstructed snapshots. Diff selectors name `mayotray.queue.agent`, `.calendar`, `.item`, `.policy`, `.cursor` and dependent `.report` keys. Keep Link delivery cursors outside state.

Blood 0.0.26, `caps: []`, ABI v1. For a release **containing this package**, the versioned install form is:

```sh
blood pkg add --path blood/mayotray_queue --name mayotray.queue github:mayotray/mayotray@v0.2.0
```

Queue is new since the original v0.2.0 tag. Replace that example pin with a revision containing the package. From this workspace use `pnpm --filter @mayotray/queue build` and `node packages/queue/scripts/benchmark.mjs`.

## Limits

All wire numbers are safe JSON integers, clock coordinates within ±4,000,000,000,000,000 ms. IDs and metadata keys are 1–96 ASCII letters, digits, `.`, `_` or `-`. Up to 16 metadata pairs (512-byte string values), 32 unique skills/tags per list (96 bytes each), 32 escalation tiers, 4,096 items, 128 agents, 128 policies, 64 calendars, 16,384 total intervals, 64 pauses per item including carried closed intervals (32,768 total), 8,192 edits and 8 dispatches per batch. Capacity and weight are 1..1,000,000. Snapshots are capped at 2 MiB, ABI frames at 8 MiB, 500,000 nodes and depth 32. Domain limits report `{ reason, observed, limit }`; the shared frame guard can reject before decoding.

## Trust Boundary

The engine validates snapshot structure, skills, capacity, state transitions and interval arithmetic for supplied inputs. It cannot verify that the roster, events, timestamps or calendar coverage are authentic. The host owns trusted build and history pins, authentication, authorization, persistence, retention, delivery and escalation side effects. Never include secrets in items or reasons.
