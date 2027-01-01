# Engine state and persistence

**28 engines on [main at f49474d](https://github.com/mayotray/mayotray/commit/f49474d7cda62d9cd1f30c3833a14c72e459aacb) passed all three modes.** The working branch at `cc85aa8` adds the Link registry and Palette definitions, bringing the count to 30. Each of those 30 also passed History inspection and an isolated fork. The current branch also opens those 30 engines through a common session and reopens them on SQLite KV. TimeTravel adds a 31st document engine with a separate clock recovery suite.

This audit covers 34 engine packages on the working branch. Main has 31 of those packages. History, Palette and TimeTravel are local additions. Link already exists on main with caller-owned state. The counts describe source revisions, independent of npm release status.

## What counts as support?

| Mode | Who holds the state? | Test |
|---|---|---|
| Stateless | Caller | Supply a snapshot, context and edits. Compare repeated results and verify the input stays intact. For record models, supply a private working map. |
| Stateful in memory | Host with `MemoryStorage` | Create a document and commit the same edits through Brain. Compare state with the stateless result. |
| Stateful and persistent | Host with file-backed SQLite | Compare pins and receipts with memory. Close the store, reopen it, read the revision and retry the request without advancing the head. |

A transaction number in a returned snapshot does not imply a stored journal. A caller can also keep just the latest snapshot in a variable. The two hosted paths above provide revision checks, receipts and historical reads in addition to retaining state.

## Verified document engines

Every row passed all three modes. Each row links to the SDK and names the actual stateless entry point. The hosted factory works with either storage adapter. The last column identifies the representative edit tested.

| Engine | Stateless | Memory and SQLite | Exercise |
|---|---|---|---|
| [allocations](../packages/allocations) | `createAllocations` | `createDurableAllocations` | Allocate a total across periods |
| [calendar](../packages/calendar) | `createCalendar` | `createDurableCalendar` | Create a calendar |
| [commitments](../packages/commitments) | `createCommitments` | `createDurableCommitments` | Offer and commit an agreement |
| [config](../packages/config) | `createConfig` | `createDurableConfig` | Define and set a flag |
| [diagram](../packages/diagram) | `createDiagram` | `createDurableDiagram` | Add a node |
| [doc](../packages/doc) | `createDoc` | `createDurableDoc` | Set a deck template |
| [emulate](../packages/emulate) | `createEmulate` | `createDurableEmulate` | Bind a service input |
| [facts](../packages/facts) | `createFacts` | `createDurableFacts` | Assert membership |
| [graph](../packages/graph) | `createGraph` | `createDurableGraph` | Add an asset node |
| [inventory](../packages/inventory) | `createInventory` | `createDurableInventory` | Receive stock |
| [ledger](../packages/ledger) | `createLedger` | `createDurableLedger` | Create an account |
| [markdown](../packages/markdown) | `createMarkdown` | `createDurableMarkdown` | Set Markdown source |
| [pipeline](../packages/pipeline) | `createPipeline` | `createDurablePipeline` | Define a pipeline and start a run |
| [plan](../packages/plan) | `createPlan` | `createDurablePlan` | Schedule a task |
| [policy](../packages/policy) | `createPolicy` | `createDurablePolicy` | Set vocabulary and a rule |
| [queue](../packages/queue) | `createQueue` | `createDurableQueue` | Enqueue a case under a policy |
| [rates](../packages/rates) | `createRates` | `createDurableRates` | Append a rate table |
| [reconcile](../packages/reconcile) | `createReconcile` | `createDurableReconcile` | Match two entries |
| [schedule](../packages/schedule) | `createSchedule` | `createDurableSchedule` | Assign a resource and job |
| [search](../packages/search) | `createSearch` | `createDurableSearch` | Index a document |
| [sheet](../packages/sheet) | `createSheetKit` | `createWorkbook` | Edit a cell in the full tier |
| [slides](../packages/slides) | `createSlides` | `createDurableSlides` | Set a deck |
| [sql](../packages/sql) | `createSql` | `createDurableSql` | Create a table and saved view |
| [table](../packages/table) | `createTable` | `createDurableTable` | Define a table and insert a row |
| [timesheets](../packages/timesheets) | `createTimesheets` | `createDurableTimesheets` | Record work time |
| [todos](../packages/todos) | `createTodos` | `createDurableTodos` | Create a list and related tasks |
| [video](../packages/video) | `createVideo` | `createDurableVideo` | Place a clip and marker |
| [workflow](../packages/workflow) | `createWorkflow` | `createDurableWorkflow` | Start a workflow |

### Additional document models on the working branch

| Engine | Stateless | Memory and SQLite | Exercise |
|---|---|---|---|
| [link](../packages/link/src/records.ts) | `createLink` | `createDurableLink({ wasm, store })` | Add a relationship |
| [palette](../packages/palette/src/records.ts) | `createPalette` | `createDurablePalette({ wasm, store })` | Define a swatch |

Link owns the relationship and cursor semantics. The host stores the registry once. A historical fork retains endpoint IDs and has no delivery bindings. Reverting a live registry in place raises `ForkRequired`. Palette owns swatches, background and lens definitions. Authored highlights stay in the source application's commits. The [independent state tests](../packages/conformance/test/independent-state.test.ts) cover these distinctions.

## Four engines with different state requirements

| Engine | Stateless | In memory | Persistent | Recommendation |
|---|---|---|---|---|
| [Brain](../packages/brain/src/index.ts) | Plan and verify | Host owns the journal | Host owns the journal | Keep Brain stateless. A second journal would duplicate the host's work. |
| [PDF](../packages/pdf/src/index.ts) | Inspect and render | Caller keeps output bytes | Caller stores the artifact | Keep rendering stateless. Preserve the document pin, fonts, renderer build and artifact when reproducibility matters. |
| [History](../packages/history/src/index.ts) | Select, compare and query supplied sources | Default catalog and archive | `createKvHistory` | Preserve the source logs for queries about actions between tags. |
| [TimeTravel](../packages/timetravel/src/index.ts) | `transition(clock, command)` | `driver(clock)` or local session | `createDurableTimeTravel` | Use the document for durable retries and restart recovery. |

The in-memory clock driver pauses on import and starts with an empty receipt map. Reopening a hosted clock preserves the committed mode and receipts. Time advances only on explicit input. The [session tests](../packages/conformance/test/kv-session.test.ts) exercise recovery in a new process, archive loss and replay after compaction.

## Open work outside the branch

| Work | Current capability | Change for consistency |
|---|---|---|
| [Selection #70](https://github.com/mayotray/mayotray/pull/70), built on [#68](https://github.com/mayotray/mayotray/pull/68) | Standalone catalog with Brain planning, memory and SQLite logs. Application callback resolves references. Saved versions still include matches. | Expose independent resolution against supplied input. Version declarations by stable ID, including editable names. Use the common host for declarations. Keep cached membership and historical indexes optional. |
| [Tray #63](https://github.com/mayotray/mayotray/pull/63) and [health #64](https://github.com/mayotray/mayotray/pull/64) | Live coordination with memory and SQLite. The coordinator stores its own registry and delivery state. | Expose pure planning and health evaluation over supplied inputs. Version policies and observations. Keep leases and pending side effects out of forks. Integrate the Link model with the coordinator's transaction boundary before replacing its registry. |
| [Enumerable #67](https://github.com/mayotray/mayotray/pull/67) | Query prototype with caller-managed snapshots of selection references | Keep enumeration stateless. Let Selection or the application own saved declarations. |
| [Color #66](https://github.com/mayotray/mayotray/pull/66) | Prototype over supplied swatches and gradients | Keep color operations stateless. Palette can own saved definitions. |

The Selection and Tray checks ran against `fbb18e6`, including the standalone catalog, Tray selections and recovery suites. The health, Enumerable and Color proposals are outside the mode test matrix.

## Common initialization

[Session setup](mayotray.composition.md#shared-initialization) binds the shared services once. The application passes `session.open(id, createDurableX, { wasm, ...options })` for each document. Plan keeps its calendar, Workflow its blueprint and Emulate its initial world. Every handle supports `snapshot()`. Sheet retains range reads. History manages a separate catalog and archive. Brain and PDF remain stateless.

**Keep mode checks in CI.** Require every new document engine to supply initialization and a representative edit. Identify compute-only engines and specialized services explicitly. A successful fork proves recoverable data, with no guarantee that live external effects can safely resume.

## Evidence and scope

The [mode suite](../packages/conformance/test/engine-modes.test.mjs) uses the [public SDK fixtures](../packages/conformance/test/durable-fixtures.mjs). The separate build of main used the same 28 document cases through `snapshot({ at })`, omitting the branch-only History and record APIs. On the working branch, the tests also read through `revisionAt`, inspect an archived tag, and compare each isolated fork with the kit's own fork result.

The matrix exercises one representative change per engine, with a fixed execution context. Closing and reopening SQLite tests persistence across connections. It does not simulate a power failure or certify every operation, codec, runtime or third-party storage backend. KV, Host, Cloudflare, CLI, test tools and interchange codecs are infrastructure or entry points for the engines above.

### Run the working branch checks

1. Install dependencies with `pnpm install --frozen-lockfile`.
2. Build the packages with `pnpm build`.
3. Run `pnpm exec vitest run packages/conformance/test/engine-modes.test.mjs packages/conformance/test/kv*.test.ts`.
