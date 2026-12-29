# mayotray

**The standard library for the stuff businesses actually do—headless, deterministic domain primitives built to earn an agent's trust.**

> **Experimental.** mayotray is built on pre-alpha Blood (`0.0.x`). APIs and
> behavior may change as both projects evolve. Pin and review the versions you
> use before relying on them.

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

This catalog describes `main`. The [v0.1.0 release](https://github.com/mayotray/mayotray/tree/v0.1.0) includes 21 npm packages under `@mayotray/`: `brain`, `calendar`, `cli`, `cloudflare`, `config`, `doc`, `emulate`, `facts`, `graph`, `host`, `inventory`, `ledger`, `link`, `pipeline`, `plan`, `policy`, `search`, `sheet`, `slides`, `table` and `workflow`. Use the tagged documentation for the APIs in that release.

Four packages are available from source on `main` for the next npm release, not in `0.1.0`: `@mayotray/diagram`, `@mayotray/pdf`, `@mayotray/sql` and `@mayotray/video`. See [Quick Verification](#quick-verification) to build them locally.

#### Core Substrate & Host Infrastructure

| Role | Package | Owns |
| --- | --- | --- |
| Core substrate | [`mayotray.abi`](blood/mayotray_abi) | Canonical JSON framing and shared ABI types. |
| Core substrate | [`@mayotray/brain`](packages/brain) · [`mayotray.brain`](blood/mayotray_brain) | Standalone revision history, commit planning, and retained history verification. |
| Core substrate | [`mayotray.link`](blood/mayotray_link) · [`@mayotray/link`](packages/link) | Cross-primitive bindings, propagation planning, and Cut settlement. |
| Host infrastructure | [`@mayotray/host`](packages/host) | Wasm loading, durable commits, and detached replay over caller-supplied storage. |
| Host infrastructure | [`@mayotray/cloudflare`](packages/cloudflare) | Cloudflare Durable Object storage and routing adapters. |
| CLI | [`@mayotray/cli`](packages/cli) | Bounded, offline inspection and verification from files or stdin. |

#### Standalone Domain Primitives (`kind: "primitive"`)

Each primitive owns one domain and runs without loading another domain engine.

| Blood engine | TypeScript SDK | Domain calculus |
| --- | --- | --- |
| [`mayotray.sheet`](blood/mayotray_sheet) | [`@mayotray/sheet`](packages/sheet) | Spreadsheet formulas, cell dependencies, and recalculation. |
| [`mayotray.table`](blood/mayotray_table) | [`@mayotray/table`](packages/table) | Typed records, relational constraints, and saved queries. |
| [`mayotray.facts`](blood/mayotray_facts) | [`@mayotray/facts`](packages/facts) | Rule evaluation, derived facts, and proofs of conclusions. |
| [`mayotray.calendar`](blood/mayotray_calendar) | [`@mayotray/calendar`](packages/calendar) | Recurrence, time zones, availability, and booking conflicts. |
| [`mayotray.ledger`](blood/mayotray_ledger) | [`@mayotray/ledger`](packages/ledger) | Exact double-entry postings, reversals, balances, and period close. |
| [`mayotray.plan`](blood/mayotray_plan) | [`@mayotray/plan`](packages/plan) | Task dependency scheduling, resource constraints, and critical paths. |
| [`mayotray.graph`](blood/mayotray_graph) | [`@mayotray/graph`](packages/graph) | Directed property graphs, lineage, and downstream impact. |
| [`mayotray.diagram`](blood/mayotray_diagram) | [`@mayotray/diagram`](packages/diagram) | Incremental scene editing, integer layout, orthogonal routes, SVG and a Mermaid subset. |
| [`mayotray.doc`](blood/mayotray_doc) | [`@mayotray/doc`](packages/doc) | Structured documents, bound values, and publication checks. |
| [`mayotray.slides`](blood/mayotray_slides) | [`@mayotray/slides`](packages/slides) | Spatial presentations, layout geometry, and bound slide elements. |
| [`mayotray.video`](blood/mayotray_video) | [`@mayotray/video`](packages/video) | Source spans, multi-track timeline edits, animation curves and exact render plans. |
| [`mayotray.config`](blood/mayotray_config) | [`@mayotray/config`](packages/config) | Layered settings, sealed guardrails, typed vocabularies and feature flags. |
| [`mayotray.workflow`](blood/mayotray_workflow) | [`@mayotray/workflow`](packages/workflow) | State transitions, approval quorums, and service deadlines. |
| [`mayotray.pipeline`](blood/mayotray_pipeline) | [`@mayotray/pipeline`](packages/pipeline) | DAG routing, step results, durable timers, retries, and dead letters. |
| [`mayotray.policy`](blood/mayotray_policy) | [`@mayotray/policy`](packages/policy) | Schema-bound access decisions, approval obligations, and policy change impact. |
| [`mayotray.emulate`](blood/mayotray_emulate) | [`@mayotray/emulate`](packages/emulate) | Stateful REST simulation, idempotent requests and webhook outboxes. |
| [`mayotray.inventory`](blood/mayotray_inventory) | [`@mayotray/inventory`](packages/inventory) | Stock reservations, lot costing, and material availability. |
| [`mayotray.search`](blood/mayotray_search) | [`@mayotray/search`](packages/search) | Deterministic document ranking, typed facets, and highlights. |
| [`mayotray.sql`](blood/mayotray_sql) | [`@mayotray/sql`](packages/sql) | Relational queries, window functions and materialized views over typed snapshots. |

#### Composed Document Tools (`kind: "composed"`)

[`mayotray.pdf`](blood/mayotray_pdf) · [`@mayotray/pdf`](packages/pdf) is a stateless PDF 1.7 renderer. It composes `mayotray.doc`, `mayotray.slides`, `mayotray.sheet` and `mayotray.ledger` to publish their native snapshots, or renders layout blocks directly.

#### Opt-In Boundary Codecs

- [`mayotray.sheet.xlsx`](blood/mayotray_sheet_xlsx) · [`@mayotray/sheet/xlsx`](packages/sheet/README.md#import-and-export-xlsx): Excel workbook import and export.
- [`mayotray.slides.pptx`](blood/mayotray_slides_pptx) · [`@mayotray/slides/pptx`](packages/slides/README.md#exchange-powerpoint-files): PowerPoint deck import and export.
- [`mayotray.doc.docx`](blood/mayotray_doc_docx) · [`@mayotray/doc/docx`](packages/doc/README.md#exchange-word-documents): Word document import and export.
- [`mayotray.csv`](blood/mayotray_csv) · [`@mayotray/table/csv`](packages/table/README.md#csv-import-and-export-opt-in) · [`@mayotray/sheet/csv`](packages/sheet/README.md#import-and-export-csv): delimited records for typed tables and worksheet grids.
- [`@mayotray/calendar/ics`](packages/calendar/README.md#export-for-rules-or-display): iCalendar event import and export.
- [`@mayotray/pipeline/n8n`](packages/pipeline/n8n): n8n workflow JSON import and export.

History and replay use canonical native snapshots, not external file bytes. Codecs fail closed by default. Explicit `partial: true` (`--partial` in the CLI where supported) permits only supported omissions and returns a structured `losses[]` report of what was lost and where. Malformed input and exceeded limits still fail.

## Four Standard Interfaces

1. **Wasm ABI v1:** `mayotray_run` exchanges canonical JSON frames with a deterministic, zero-import guest. The [conformance suite](packages/conformance) also pins the legacy ABI v1 profiles.
2. **Runtime TypeScript SDKs:** Browser-clean `@mayotray/<kit>` entrypoints accept Wasm bytes or a compiled module as `{ wasm }`. The `/node` entrypoints load packaged Wasm from disk in Node or Bun.
3. **Unix CLI:** [`@mayotray/cli`](packages/cli) runs offline against files or stdin, with `--json` output. The primitive verbs work on native snapshots or use `--at` to select pinned history:
   - Snapshot (5): `inspect`, `audit`, `trace`, `impact`, `preview`.
   - Brain/Link (5): `log`, `diff`, `replay`, `verify`, `lineage`.

   `diff` compares canonical row keys. `replay` re-executes by default; explicit `--restore` verifies and reconstructs state without re-executing operations.
4. **Declarative tool catalogs:** Domain SDKs, Host, and Link export plain JSON Schema at `./tools.json`. Boundary codecs publish separate [`/xlsx/tools.json`](packages/sheet/xlsx/tools.json), [`/pptx/tools.json`](packages/slides/pptx/tools.json), [`/docx/tools.json`](packages/doc/docx/tools.json), [`/n8n/tools.json`](packages/pipeline/n8n/tools.json), [`/ics/tools.json`](packages/calendar/ics/tools.json), and CSV catalogs for [Table](packages/table/csv/tools.json) and [Sheet](packages/sheet/csv/tools.json). Descriptors can be read without loading the SDK or Wasm; the embedding host owns authorization, history resolution, artifact storage, and execution.

## Runnable Examples

- [Calendar + Sheet operating model](examples/calendar-sheet-ops): book a client job, recalculate margin, and compare staffing plans without changing the live schedule.
- [Offline harness inspection and approval](examples/pi-durable-inspection): catch a workbook error before approving a deck and release it with checkable evidence.
- [Offline MCP bridge](examples/mcp-bridge): discover tool descriptors, check a pinned schedule, and publish an audited ICS artifact with an explicit loss report.
- [Offline pipeline adapters](examples/pipeline-adapters): run the same imported DAG through three durable host patterns and compare their replay evidence.
- [Offline REST live swap](examples/emulate-live-swap): swap an emulator for a host-injected fetch cassette, then route invoice events into ledger, pipeline and workflow.

## Quick Verification

Install a [published package](#package-catalog) with `pnpm add @mayotray/brain@0.1.0`
or `npm install @mayotray/brain@0.1.0`. Install the matching CLI with
`npm install -g @mayotray/cli@0.1.0`.

To build from source, install Node.js 24, the pnpm version pinned in
[`package.json`](package.json), Blood 0.0.26,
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
