# mayotray

**The standard library for the stuff businesses actually do—headless, deterministic domain primitives built to earn an agent's trust.**

> **Experimental.** mayotray is built on pre-alpha Blood (`0.0.x`). APIs and
> behavior may change as both projects evolve. Pin and review the versions you
> use before relying on them.

## Quickstart

On Node.js 24 or later, install one kit. No service, account or database is needed:

```sh
npm install @mayotray/ledger
```

Save this as `invoice.mjs` and run `node invoice.mjs`:

```js
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
const ledger = createLedger({ wasm: loadLedgerWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const line = (accountId, side) => ({ accountId, side, amount: "11000", currency: "USD" });
const { state } = ledger.apply({ ...ledger.init({ ctx }), baseTx: "0", ctx, edits: [
  { op: "createAccount", id: "receivable", kind: "asset", currency: "USD" },
  { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
  { op: "post", id: "invoice-1", date: "2026-01-01", lines: [line("receivable", "debit"), line("sales", "credit")] },
] });
console.log(ledger.explainBalance({ state, accountId: "receivable" }).balance); // "11000"
```

The balance is exact cents as a string, and `explainBalance` also returns the entries behind it. If the two lines differ, the engine refuses the unbalanced entry.

### Give your agent the skill

```sh
npx skills add mayotray/mayotray --skill mayotray
```

The [agent skill](.agents/skills/mayotray/SKILL.md) covers choosing a package, units, storage, browser and Worker wiring, and file formats. The [CLI](packages/cli) bundles the same text for offline use:

```sh
npm install -g @mayotray/cli
mayotray --skill
```

## The Problem

A database can store a payment. An accounting application can run a company's workflow. In between, there is almost nothing that can record a payment, reverse it when the bank rejects it, and explain the resulting balances—without dragging along an entire GUI application.

Software engineering agents can iterate autonomously because code has cheap, deterministic worlds: branches, compilers, tests, and isolated sandboxes. Almost every other kind of work—finance, accounting, sales, scheduling, planning, rules, and structured documents—lacks that substrate.

When an agent faces a real business problem today, every reusable library competes with the code the agent can write from scratch before it finishes reading the documentation. Yet writing ad-hoc code has its own hidden cost: even when generated code runs deterministically, *which* code gets written is non-deterministic from model to model and request to request. Rounding conventions, month-end dates, timezone transitions, accounting invariants, and relational rules drift silently across runs.

Reuse is an economic decision with three bills:

1. **What does it take to get it?** Finding it, understanding it, and reaching the first independently checkable answer.
2. **What does it take to run it?** Once over dinner, or across thousands of scenarios, payments, and updates over years?
3. **What does it take to believe the answer?** Knowing where the rules came from, what was actually verified, and whether you can still explain the decision years later.

## The Vision

An interface or workflow might exist for twenty minutes or for ten years. What must survive is the **verifiable core of the decision**: the records, assumptions, deterministic calculations, policy checks, reversals, and cross-domain links behind it.

`mayotray` removes the artificial wall between throwaway sandboxes and long-lived production systems. Instead of monolithic GUI applications, humans and agents compose **environments**—*trays*—out of fixed, versioned domain primitives. Whether an environment lives for ten minutes to compare strategies or ten years to run live operations, it runs on the **exact same deterministic engines**:

- **Built to earn the agent's business:** We aspire to build domain primitives that agents genuinely prefer over rebuilding fragile one-off scripts—not by mandating reuse, but by making time-to-first-checkable-answer fast, repeated execution cheap, and correctness verifiable.
- **Agreed behavior outlives any implementation:** Every primitive ships not just executable code, but worked behavioral examples, explicit edge-case coverage, and clear boundaries stating what was—and was not—verified. Even if an agent could rewrite an engine in a second, shared, independently checkable behavior across parties and across time is the durable asset.
- **Simulation, live execution, and backtesting are one mechanism:** Mount an executable state anchor and feed it an ordered sequence of events—real historical events to backtest a new strategy, live events to run operations, or explicit hypothetical assumptions to simulate future outcomes. All three use the same transition rules under explicit, pinned inputs.

## How It Works

- **Domain Primitives (`mayotray.*`):** Small, standalone, storage-agnostic engines implementing the real rules and edge cases of a domain—such as spreadsheets, typed tables, double-entry ledgers, calendars, schedules, logic rules, graphs, or structured documents. Policy choices stay with the business; domain physics stay fixed and verifiable.
- **Native History (`mayotray.brain`):** The native history model uses a hash-chained commit history for each primitive. Rather than bolting on external file-level version control, every state transition is domain-valid, inspectable at any point in time, forkable without mutating live state, and reversible through monotonic compensating transactions that preserve full audit trails.
- **Cross-Primitive Links & Coordinated Tags (`mayotray.link`):** Real outcomes span multiple domains—a change in a ledger affects a financial model, an executive memo, and a library of presentations. `mayotray.link` declares explicit dependencies, keeps related primitives synchronized with lossless typed values and errors, and traces cross-domain impact when an assumption or rule changes. A coordinated tag names a set of exact commits and verifies whether their links have settled, so multi-domain states can be audited, cloned, or backtested together.
- **Executable Slices & Nested Rollups:** History does not have to be kept hot forever—nor archived into dead backups. Environments support bounded, self-verifying executable slices that load cleanly without poisoning agent context with stale history, alongside recursive rollups that fold nested experiments into compact, replayable decision summaries.
- **Host & Interface Independence:** Core engines own pure computation only. Storage, hashing, transport, and presentation live outside the engines, so the same primitives behave identically across servers, local tools, browsers, batch pipelines, agent loops, or any user interface.

## Why Blood

`mayotray` builds its core domain engines in Blood targeting zero-import WebAssembly because four language properties directly serve this architecture:

- **Structural trust ("verified to do what?"):** Blood's capability system enforces at compile time that core engines have zero access to filesystems, networks, clocks, or ambient host state. Proving a primitive cannot exfiltrate data is structurally separate from proving its calculations match expected amounts—and stays guaranteed across updates.
- **Compact single-binary composition:** Multiple primitives compile together into one small WebAssembly artifact without duplicating runtime overhead, making multi-domain environments fast and cheap to instantiate whether they last minutes or years.
- **Deterministic, leak-free sandboxing:** Predictable cross-target math, bounded resource behavior, and self-contained codecs let agents branch and evaluate many isolated scenarios safely without host drift or memory surprises.
- **Co-located tests & fast verification loops:** Blood keeps tests alongside the implementation with fast, self-contained checking, linting, and execution—accelerating CI/CD and letting humans and agents verify and evolve domain primitives rapidly.

## Repository Layout

Blood engines (`mayotray.*`) live in [`blood/`](blood/); TypeScript packages (`@mayotray/*`) live in [`packages/`](packages/).

### Package Catalog

The [engine mode audit](docs/mayotray.engine-modes.md) compares stateless execution, in-memory sessions and SQLite recovery for each engine.
The [composition guide](docs/mayotray.composition.md) connects Sheet, Brain, Link, Palette and History in a runnable finance review.
The [persistence guide](docs/mayotray.persistence.md) covers KV adapters, recovery and integration order.

The workspace has 40 public packages. Check the [release tag](https://github.com/mayotray/mayotray/tags) matching your installed version for availability in the [`@mayotray` npm scope](https://www.npmjs.com/org/mayotray).

#### Substrate

The [worked scenarios](docs/mayotray.scenarios.md) combine History, TimeTravel and Palette across independent workbooks and tables.

| Package | Blood engine | Owns |
| --- | --- | --- |
| [`@mayotray/kv`](packages/kv) | — | Ordered byte records, snapshot reads and conditional commits in memory or SQLite. |
| [`@mayotray/host`](packages/host) | — | Wasm loading, durable commits and detached replay over caller-supplied storage. Includes `@mayotray/host/sqlite` (local SQLite store), `@mayotray/host/client` (shared subscriptions and drafts) and `@mayotray/host/csv` (shared CSV codec types). |
| [`@mayotray/palette`](packages/palette) | [`mayotray.palette`](blood/mayotray_palette) | Recall authored highlights and render temporary review lenses. |
| [`@mayotray/timetravel`](packages/timetravel) | [`mayotray.timetravel`](blood/mayotray_timetravel) | Advance and fork modeled clocks independently of recording time. |
| [`@mayotray/history`](packages/history) | [`mayotray.history`](blood/mayotray_history) | Align, compare and tag revisions across independent applications. |
| [`@mayotray/brain`](packages/brain) | [`mayotray.brain`](blood/mayotray_brain) | Revision history, commit planning and retained history verification. |
| [`@mayotray/link`](packages/link) | [`mayotray.link`](blood/mayotray_link) | Cross-primitive bindings, propagation planning and Cut settlement. |
| [`@mayotray/selection`](packages/selection) | — | Saves named rules and ordered reference membership with Brain history. |
| [`@mayotray/tray`](packages/tray) | — | Delivers linked Sheet, Slides and Doc values through Host and Link. The root runs in memory; `@mayotray/tray/sqlite` adds local persistence on Node. Requires a coordinated Host and Sheet release newer than 0.3.0. |
| [`@mayotray/cloudflare`](packages/cloudflare) | — | Durable Object storage, delivery outbox, search projection and realtime catch-up. |

[`mayotray.abi`](blood/mayotray_abi) defines the canonical JSON framing and shared types beneath every engine.

#### Domain Engines

Each engine owns one domain and runs without loading another.

| Package | Blood engine | Owns |
| --- | --- | --- |
| [`@mayotray/allocations`](packages/allocations) | [`mayotray.allocations`](blood/mayotray_allocations) | Cent-conserving splits, proration, depreciation and loan schedules. |
| [`@mayotray/calendar`](packages/calendar) | [`mayotray.calendar`](blood/mayotray_calendar) | Recurrence, time zones, availability and booking conflicts. |
| [`@mayotray/commitments`](packages/commitments) | [`mayotray.commitments`](blood/mayotray_commitments) | Offers, orders, fulfillment, claims and reversible holds. |
| [`@mayotray/config`](packages/config) | [`mayotray.config`](blood/mayotray_config) | Layered settings, sealed guardrails, typed vocabularies and feature flags. |
| [`@mayotray/emulate`](packages/emulate) | [`mayotray.emulate`](blood/mayotray_emulate) | Stateful REST simulation, idempotent requests and webhook outboxes. |
| [`@mayotray/facts`](packages/facts) | [`mayotray.facts`](blood/mayotray_facts) | Rule evaluation, derived facts and proofs of conclusions. |
| [`@mayotray/graph`](packages/graph) | [`mayotray.graph`](blood/mayotray_graph) | Directed property graphs, lineage and downstream impact. |
| [`@mayotray/inventory`](packages/inventory) | [`mayotray.inventory`](blood/mayotray_inventory) | Stock reservations, lot costing and material availability. |
| [`@mayotray/ledger`](packages/ledger) | [`mayotray.ledger`](blood/mayotray_ledger) | Exact double-entry postings, reversals, balances and period close. |
| [`@mayotray/markdown`](packages/markdown) | [`mayotray.markdown`](blood/mayotray_markdown) | Parsing, task and link extraction, section edits and safe HTML. |
| [`@mayotray/pipeline`](packages/pipeline) | [`mayotray.pipeline`](blood/mayotray_pipeline) | DAG routing, step results, durable timers, retries and dead letters. |
| [`@mayotray/plan`](packages/plan) | [`mayotray.plan`](blood/mayotray_plan) | Task dependencies, working calendars, resource conflicts and critical paths. |
| [`@mayotray/policy`](packages/policy) | [`mayotray.policy`](blood/mayotray_policy) | Schema-bound access decisions, approval obligations and policy change impact. |
| [`@mayotray/queue`](packages/queue) | [`mayotray.queue`](blood/mayotray_queue) | Skill-based dispatch, agent capacity and active-time service clocks. |
| [`@mayotray/rates`](packages/rates) | [`mayotray.rates`](blood/mayotray_rates) | Effective-dated price lists, tiered pricing and host-supplied tax tables. |
| [`@mayotray/reconcile`](packages/reconcile) | [`mayotray.reconcile`](blood/mayotray_reconcile) | Two-pool matching, many-to-many clearing and statement close. |
| [`@mayotray/schedule`](packages/schedule) | [`mayotray.schedule`](blood/mayotray_schedule) | Finite-capacity dispatch, crew skills and disruption analysis. |
| [`@mayotray/search`](packages/search) | [`mayotray.search`](blood/mayotray_search) | Deterministic document ranking, typed facets and highlights. |
| [`@mayotray/table`](packages/table) | [`mayotray.table`](blood/mayotray_table) | Typed records, relational constraints and saved queries. |
| [`@mayotray/timesheets`](packages/timesheets) | [`mayotray.timesheets`](blood/mayotray_timesheets) | Punches, overtime rules, leave accrual, approvals and job costs. |
| [`@mayotray/todos`](packages/todos) | [`mayotray.todos`](blood/mayotray_todos) | Ordered lists, subtasks, checklists and recurring work. |
| [`@mayotray/workflow`](packages/workflow) | [`mayotray.workflow`](blood/mayotray_workflow) | State transitions, approval quorums and service deadlines. |

#### Projections

Projections turn revisioned state into something a person can read, query or play.

| Package | Blood engine | Owns |
| --- | --- | --- |
| [`@mayotray/diagram`](packages/diagram) | [`mayotray.diagram`](blood/mayotray_diagram) | Incremental scene editing, integer layout, orthogonal routes, SVG and a Mermaid subset. |
| [`@mayotray/doc`](packages/doc) | [`mayotray.doc`](blood/mayotray_doc) | Structured documents, bound values and publication checks. |
| [`@mayotray/pdf`](packages/pdf) | [`mayotray.pdf`](blood/mayotray_pdf) | PDF 1.7 rendering from layout blocks or native doc, slides, sheet and ledger snapshots. |
| [`@mayotray/sheet`](packages/sheet) | [`mayotray.sheet`](blood/mayotray_sheet) | Spreadsheet formulas, cell dependencies and recalculation. |
| [`@mayotray/slides`](packages/slides) | [`mayotray.slides`](blood/mayotray_slides) | Spatial presentations, layout geometry and bound slide elements. |
| [`@mayotray/sql`](packages/sql) | [`mayotray.sql`](blood/mayotray_sql) | Relational queries, window functions and materialized views over typed snapshots. |
| [`@mayotray/video`](packages/video) | [`mayotray.video`](blood/mayotray_video) | Source spans, multi-track timeline edits, animation curves and exact render plans. |

#### CLI

| Package | Owns |
| --- | --- |
| [`@mayotray/cli`](packages/cli) | Bounded, offline inspection and verification from files or stdin, plus the bundled agent skill. |

### Interchange Codecs

Codecs are opt-in subpaths of the package that owns the data, so installing the package is enough. Importing a file produces detached records, state or proposed edits, never a commit.

| Format | Import from | Direction |
| --- | --- | --- |
| Excel workbook (`.xlsx`) | [`@mayotray/sheet/xlsx`](packages/sheet/README.md#import-and-export-xlsx) | Import and export |
| CSV worksheet | [`@mayotray/sheet/csv`](packages/sheet/README.md#import-and-export-csv) | Import and export |
| CSV typed table | [`@mayotray/table/csv`](packages/table/README.md#csv-import-and-export-opt-in) | Import and export |
| JSON Lines / NDJSON | [`@mayotray/table/jsonl`](packages/table/README.md#json-lines-import-and-export-opt-in) | Import and export |
| Word document (`.docx`) | [`@mayotray/doc/docx`](packages/doc/README.md#exchange-word-documents) | Import and export |
| PowerPoint deck (`.pptx`) | [`@mayotray/slides/pptx`](packages/slides/README.md#exchange-powerpoint-files) | Import and export |
| iCalendar events (`.ics`) | [`@mayotray/calendar/ics`](packages/calendar/README.md#import-an-icalendar-feed) | Import and export |
| iCalendar tasks (VTODO) | [`@mayotray/todos/vtodo`](packages/todos/README.md#task-interchange) | Import and export |
| todo.txt | [`@mayotray/todos/todotxt`](packages/todos/README.md#task-interchange) | Import and export |
| OFX / QFX / QBO bank statement | [`@mayotray/reconcile/ofx`](packages/reconcile/README.md#bank-statements) | Import and export |
| ISO 20022 camt.053 bank statement | [`@mayotray/reconcile/camt053`](packages/reconcile/README.md#bank-statements) | Import and export |
| Beancount journal | [`@mayotray/ledger/beancount`](packages/ledger/README.md#beancount) | Import and export |
| IIF chart and journal | [`@mayotray/ledger/iif`](packages/ledger/README.md#iif) | Import and export |
| UBL 2.1 order, receipt, invoice and credit note | [`@mayotray/commitments/ubl`](packages/commitments/README.md#ubl-21-and-peppol-billing) | Import and export |
| Microsoft Project XML (MSPDI) | [`@mayotray/plan/mspdi`](packages/plan/README.md#exchange-a-project-as-mspdi-xml) | Import and export |
| W3C SCXML state machine | [`@mayotray/workflow/scxml`](packages/workflow/README.md#exchange-a-blueprint-with-scxml) | Import and export |
| n8n workflow JSON | [`@mayotray/pipeline/n8n`](packages/pipeline/n8n/README.md) | Import and export |
| TOML | [`@mayotray/config/toml`](packages/config/README.md#import-and-export-layer-files) | Import and export |
| dotenv | [`@mayotray/config/dotenv`](packages/config/README.md#import-and-export-layer-files) | Import and export |
| Graphviz DOT | [`@mayotray/graph/dot`](packages/graph/README.md#graph-interchange-dot-and-jgf) | Import and export |
| JSON Graph Format (JGF) | [`@mayotray/graph/jgf`](packages/graph/README.md#graph-interchange-dot-and-jgf) | Import and export |
| Mermaid; SVG and scene JSON | [`@mayotray/diagram/codecs`](packages/diagram/CODECS.md) | Mermaid import and export; SVG and JSON export |
| OpenTimelineIO | [`@mayotray/video/otio`](packages/video/README.md#exchange-cuts-with-an-editor) | Import and export |
| Final Cut Pro XML (FCPXML) | [`@mayotray/video/fcpxml`](packages/video/README.md#exchange-cuts-with-an-editor) | Import and export |
| CMX 3600 EDL | [`@mayotray/video/edl`](packages/video/README.md#exchange-cuts-with-an-editor) | Import and export |
| FFmpeg filter graph; SRT and WebVTT captions | [`@mayotray/video/ffmpeg`](packages/video/README.md#render-plan-and-optional-renderer) | Export |

The office and CSV codecs run on their own Blood engines: [`mayotray.sheet.xlsx`](blood/mayotray_sheet_xlsx), [`mayotray.doc.docx`](blood/mayotray_doc_docx), [`mayotray.slides.pptx`](blood/mayotray_slides_pptx) and [`mayotray.csv`](blood/mayotray_csv).

History and replay use canonical native snapshots, not external file bytes. Codecs refuse unsupported input by default. Where a codec accepts `partial: true` (`--partial` in the CLI where supported), it permits only documented omissions and returns a structured `losses[]` report of what was lost and where. Malformed input and exceeded limits still fail.

## Four Standard Interfaces

1. **Wasm ABI v1:** `mayotray_run` exchanges canonical JSON frames with a deterministic, zero-import guest. The [conformance suite](packages/conformance) also pins the legacy ABI v1 profiles.
2. **Runtime TypeScript SDKs:** Browser-clean `@mayotray/<kit>` entrypoints accept Wasm bytes or a compiled module as `{ wasm }`. The `/node` entrypoints load packaged Wasm from disk in Node or Bun.
3. **Unix CLI:** [`@mayotray/cli`](packages/cli) runs offline against files or stdin, with `--json` output. The primitive verbs work on native snapshots or use `--at` to select pinned history:
   - Snapshot (5): `inspect`, `audit`, `trace`, `impact`, `preview`.
   - Brain/Link (5): `log`, `diff`, `replay`, `verify`, `lineage`.

   `diff` compares canonical row keys. `replay` re-executes by default; explicit `--restore` verifies and reconstructs state without re-executing operations.
4. **Declarative tool catalogs:** Domain SDKs, Host, and Link export plain JSON Schema at `./tools.json`. File codecs publish their own catalog beside the module, such as `@mayotray/reconcile/ofx/tools.json`; the diagram and FFmpeg renderers do not have one. Descriptors can be read without loading the SDK or Wasm; the embedding host owns authorization, history resolution, artifact storage, and execution.

## Runnable Examples

- [Declarative tray forecast](examples/tray-forecast): one sheet feeds two decks and a memo through `@mayotray/tray` links; a `#DIV/0!` blocks PPTX until the input is fixed.
- [Calendar + Sheet operating model](examples/calendar-sheet-ops): book a client job, recalculate margin, and compare staffing plans without changing the live schedule.
- [Offline harness inspection and approval](examples/pi-durable-inspection): catch a workbook error before approving a deck and release it with checkable evidence.
- [Offline MCP bridge](examples/mcp-bridge): discover tool descriptors, check a pinned schedule, and publish an audited ICS artifact with an explicit loss report.
- [Offline pipeline adapters](examples/pipeline-adapters): run the same imported DAG through three durable host patterns and compare their replay evidence.
- [Offline REST live swap](examples/emulate-live-swap): swap an emulator for a host-injected fetch cassette, then route invoice events into ledger, pipeline and workflow.

## Quick Verification

To build from source, install Node.js 24, the pnpm version pinned in
[`package.json`](package.json), Blood 0.0.30,
`clang`, and `wasm-ld` (from LLVM's `lld`) before building.

From the repository root, run `pnpm check:fast` as the fail-fast static contract and lint gate before the workspace build and tests:

```sh
pnpm install --frozen-lockfile
pnpm check:fast
blood pkg fetch && blood check && blood lint && blood test
pnpm build && pnpm typecheck && pnpm test
```

`pnpm test` includes the [contract-conformance suite](packages/conformance) and [property-based stress tests](packages/stress-tear). After building, run `pnpm examples:verify-parity` with Node and Bun to compare scenario outputs byte for byte.

See [Wasm artifact identity and provenance](docs/WASM_PROVENANCE.md). Run `pnpm wasm:manifest` to record identities and ABI metadata for built Wasm artifacts. Run `pnpm wasm:verify-repro` to rebuild the selected artifacts in separate directories and compare their bytes.

## Continuous Integration

CI workflows run on [Blacksmith](https://www.blacksmith.sh/).

<a href="https://www.blacksmith.sh/">
  <img src=".github/assets/blacksmith-ci.png" alt="CI powered by Blacksmith" width="210" />
</a>

## Intentionality Software

<a href="https://intentionality.software">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/intentionality-software-dark.png" />
    <img src=".github/assets/intentionality-software-light.png" alt="Intentionality Software" width="200" />
  </picture>
</a>

*Thoughtful tools for meaningful work.*

- **[CanvasView](https://canvasview.dev)** — Shared canvases for teams and agents.
- **[SeedSpec](https://seedspec.dev)** — Portable spec protocol for AI agents.
- **[mayotray](https://mayotray.dev)** — Headless engines for apps and agents.
- **[Bedstone](https://bedstone.dev)** — Self-hosted cryptographic artifact repositories.

## License

[MIT](LICENSE)
