import { MemoryStorage, restoreSlice,
  type ExecutableSlice, type Revision, type Row as JournalRow, type SliceBounds } from "@mayotray/host";
import { createBrain } from "@mayotray/brain";
import type { Snapshot as Sheet } from "@mayotray/sheet";
import { allocationsWasmUrl, createDurableAllocations } from "@mayotray/allocations";
import { calendarWasmUrl, createDurableCalendar } from "@mayotray/calendar";
import { commitmentsWasmUrl, createDurableCommitments } from "@mayotray/commitments";
import { configWasmUrl, createDurableConfig } from "@mayotray/config";
import { createDurableDiagram, diagramWasmUrl } from "@mayotray/diagram";
import { createDurableDoc, docWasmUrl } from "@mayotray/doc";
import { createDurableEmulate, emulateWasmUrl } from "@mayotray/emulate";
import { createDurableFacts, factsWasmUrl } from "@mayotray/facts";
import { createDurableGraph, graphWasmUrl } from "@mayotray/graph";
import { createDurableInventory, inventoryWasmUrl } from "@mayotray/inventory";
import { createDurableLedger, ledgerWasmUrl } from "@mayotray/ledger";
import { createDurableLink, linkWasmUrl } from "@mayotray/link";
import { createDurableMarkdown, markdownWasmUrl } from "@mayotray/markdown";
import { createDurablePalette, paletteWasmUrl } from "@mayotray/palette";
import { createDurablePipeline, pipelineWasmUrl } from "@mayotray/pipeline";
import { createDurablePlan, planWasmUrl } from "@mayotray/plan";
import { createDurablePolicy, policyWasmUrl } from "@mayotray/policy";
import { createDurableQueue, queueWasmUrl } from "@mayotray/queue";
import { createDurableRates, ratesWasmUrl } from "@mayotray/rates";
import { createDurableReconcile, reconcileWasmUrl } from "@mayotray/reconcile";
import { createDurableSchedule, scheduleWasmUrl } from "@mayotray/schedule";
import { createDurableSearch, searchWasmUrl } from "@mayotray/search";
import { createDurableSlides, slidesWasmUrl } from "@mayotray/slides";
import { createDurableSql, sqlWasmUrl } from "@mayotray/sql";
import { createDurableTable, tableWasmUrl } from "@mayotray/table";
import { createDurableTimesheets, timesheetsWasmUrl } from "@mayotray/timesheets";
import { createDurableTimeTravel, timetravelWasmUrl } from "@mayotray/timetravel";
import { createDurableTodos, todosWasmUrl } from "@mayotray/todos";
import { createDurableVideo, videoWasmUrl } from "@mayotray/video";
import { createDurableWorkflow, workflowWasmUrl } from "@mayotray/workflow";
import { allocations } from "./allocations.js";
import { calendar } from "./calendar.js";
import { commitments } from "./commitments.js";
import { config } from "./config.js";
import { context, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";
import { diagram } from "./diagram.js";
import { doc, graph, ledger, workflow } from "./domains.js";
import { emulate } from "./emulate.js";
import { link } from "./link.js";
import { markdown } from "./markdown.js";
import { palette } from "./palette.js";
import { pipeline } from "./pipeline.js";
import { inventory, plan } from "./planning.js";
import { policy } from "./policy.js";
import { queue } from "./queue.js";
import { rates } from "./rates.js";
import { reconcile } from "./reconcile.js";
import { facts, search, table } from "./records.js";
import { schedule } from "./schedule.js";
import { slides } from "./slides.js";
import { sql } from "./sql.js";
import { timesheets } from "./timesheets.js";
import { timetravel } from "./timetravel.js";
import { todos } from "./todos.js";
import { video } from "./video.js";

export function historyPort() {
  return createBrain({ wasm: wasm(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))) });
}

function store(doc: string) {
  return { storage: new MemoryStorage(), brain: historyPort(),
    requireBuild: true, doc, actor: "mayotray", authorize: () => false, sampleContext: () => context };
}

type Result<S> = { grade: "re-execute"; revision: Revision; state: S };
type Codec<S> = { toRows(state: S): JournalRow[]; fromRows(rows: JournalRow[]): S };
type Runtime<S> = {
  kit: Codec<S>;
  reexecute(slice: ExecutableSlice<S>, pins: SliceBounds): Promise<Result<S>>;
};

function adapter<S extends object>(diagnose: (state: S, args: Options) => Report | Promise<Report>,
  open: (options: ReturnType<typeof store>, state: S) => Runtime<S> | Promise<Runtime<S>>) {
  const runtime = (slice: ExecutableSlice<Row>, pins: SliceBounds) => open(store(pins.start.doc), slice.anchor.state as S);
  return {
    run: (state: Row, args: Options) => diagnose(state as S, args),
    async replay(slice: ExecutableSlice<Row>, pins: SliceBounds) {
      return (await runtime(slice, pins)).reexecute(slice as ExecutableSlice<S>, pins);
    },
    async replayRows(slice: ExecutableSlice<Row>, pins: SliceBounds) {
      const { reexecute, kit } = await runtime(slice, pins);
      const { state } = await reexecute(slice as ExecutableSlice<S>, pins);
      return kit.toRows(state);
    },
    async restore(slice: ExecutableSlice<Row>, pins: SliceBounds) {
      const { kit } = await runtime(slice, pins);
      return restoreSlice(slice as ExecutableSlice<S>, pins, kit);
    },
  };
}

type Store = ReturnType<typeof store>;
const openLink = (store: Store) => createDurableLink({ store, wasm: wasm(linkWasmUrl) });
const openPalette = (store: Store) => createDurablePalette({ store, wasm: wasm(paletteWasmUrl) });
const openTimeTravel = (store: Store) => createDurableTimeTravel({ store, wasm: wasm(timetravelWasmUrl) });

const engines = {
  sheet: adapter<Sheet>(async (state, args) => (await import("./sheet.js")).sheet(state, args),
    async () => (await import("./sheet.js")).workbook()),
  allocations: adapter(allocations, store => createDurableAllocations({ store, wasm: wasm(allocationsWasmUrl) })),
  calendar: adapter(calendar, store => createDurableCalendar({ store, wasm: wasm(calendarWasmUrl) })),
  commitments: adapter(commitments, store => createDurableCommitments({ store, wasm: wasm(commitmentsWasmUrl) })),
  config: adapter(config, store => createDurableConfig({ store, wasm: wasm(configWasmUrl) })),
  diagram: adapter(diagram, store => createDurableDiagram({ store, wasm: wasm(diagramWasmUrl) })),
  doc: adapter(doc, store => createDurableDoc({ store, wasm: wasm(docWasmUrl) })),
  emulate: adapter(emulate, store => createDurableEmulate({ store, wasm: wasm(emulateWasmUrl) })),
  facts: adapter(facts, store => createDurableFacts({ store, wasm: wasm(factsWasmUrl) })),
  graph: adapter(graph, store => createDurableGraph({ store, wasm: wasm(graphWasmUrl) })),
  inventory: adapter(inventory, store => createDurableInventory({ store, wasm: wasm(inventoryWasmUrl) })),
  ledger: adapter(ledger, store => createDurableLedger({ store, wasm: wasm(ledgerWasmUrl) })),
  link: adapter((state, args) => link(state, args, openLink(store("link")).kit), openLink),
  markdown: adapter(markdown, store => createDurableMarkdown({ store, wasm: wasm(markdownWasmUrl) })),
  palette: adapter((state, args) => palette(state, args, openPalette(store("palette")).kit), openPalette),
  pipeline: adapter(pipeline, store => createDurablePipeline({ store, wasm: wasm(pipelineWasmUrl) })),
  plan: adapter(plan, (store, { calendar }) => createDurablePlan({ store, calendar, wasm: wasm(planWasmUrl) })),
  policy: adapter(policy, store => createDurablePolicy({ store, wasm: wasm(policyWasmUrl) })),
  queue: adapter(queue, store => createDurableQueue({ store, wasm: wasm(queueWasmUrl) })),
  rates: adapter(rates, store => createDurableRates({ store, wasm: wasm(ratesWasmUrl) })),
  reconcile: adapter(reconcile, store => createDurableReconcile({ store, wasm: wasm(reconcileWasmUrl) })),
  schedule: adapter(schedule, store => createDurableSchedule({ store, wasm: wasm(scheduleWasmUrl) })),
  search: adapter(search, store => createDurableSearch({ store, wasm: wasm(searchWasmUrl) })),
  slides: adapter(slides, store => createDurableSlides({ store, wasm: wasm(slidesWasmUrl) })),
  sql: adapter(sql, store => createDurableSql({ store, wasm: wasm(sqlWasmUrl) })),
  table: adapter(table, store => createDurableTable({ store, wasm: wasm(tableWasmUrl) })),
  timesheets: adapter(timesheets, store => createDurableTimesheets({ store, wasm: wasm(timesheetsWasmUrl) })),
  timetravel: adapter((state, args) => timetravel(state, args, openTimeTravel(store("timetravel")).kit), openTimeTravel),
  todos: adapter(todos, store => createDurableTodos({ store, wasm: wasm(todosWasmUrl) })),
  video: adapter(video, store => createDurableVideo({ store, wasm: wasm(videoWasmUrl) })),
  workflow: adapter(workflow, (store, { blueprint }) => createDurableWorkflow({ store, blueprint, wasm: wasm(workflowWasmUrl) })),
};

export const primitiveKinds = Object.keys(engines);
const clockKinds = ["allocations", "calendar", "commitments", "markdown", "queue", "rates", "reconcile", "timesheets", "todos", "workflow"];

export type Kind = keyof typeof engines;

export function kindOf({ engine }: Row) {
  const kind = typeof engine === "string" && /^mayotray\.([a-z]+)\/1$/.exec(engine)?.[1];
  return kind && Object.hasOwn(engines, kind) ? kind as Kind : undefined;
}

/** The pins name the engine. Every snapshot except a Clock also carries its own label, which must agree. */
export function pinnedKind(state: Row, { start: { engine }, end }: SliceBounds) {
  const kind = kindOf({ engine });
  const label = kind === "timetravel" && !("engine" in state) ? engine : state.engine;
  requireDomain(kind && end.engine === engine && label === engine, "Expected matching engine and pins");
  return kind;
}

export function primitive(state: Row, args: Options, kind = kindOf(state)) {
  requireInput(kind && (!args.kind || args.kind === kind), "Unrecognized input or --kind mismatch");
  requireInput(args.time === undefined || clockKinds.includes(kind) && ["audit", "preview", "impact"].includes(args.verb),
    `Use --time with audit, impact or preview for: ${clockKinds.join(", ")}`);
  requireInput(!args.cell || kind === "sheet", "Use --cell only for Sheet trace");
  requireInput(!args.explicitDepth || kind === "sheet" || kind === "graph", "Use --depth with Sheet or Graph");
  requireInput(!args.query || ["table", "inventory", "search"].includes(kind) ||
    ["commitments", "rates", "sql", "video"].includes(kind) && ["audit", "preview"].includes(args.verb) ||
    kind === "policy" && args.verb === "preview" ||
    kind === "graph" && ["trace", "impact"].includes(args.verb), `Unsupported --query for ${kind} ${args.verb}`);
  requireInput(args.verb !== "impact" || !args.set ||
    ["table", "facts", "plan", "policy", "inventory", "search", "calendar"].includes(kind),
    `Use preview for ${kind} edits`);
  return engines[kind].run(state, args);
}

function engine(slice: ExecutableSlice<Row>, pins: SliceBounds) {
  return engines[pinnedKind(slice.anchor.state, pins)];
}

export function replay(slice: ExecutableSlice<Row>, pins: SliceBounds) {
  return engine(slice, pins).replay(slice, pins);
}

export function replayRows(slice: ExecutableSlice<Row>, pins: SliceBounds) {
  return engine(slice, pins).replayRows(slice, pins);
}

export function restore(slice: ExecutableSlice<Row>, pins: SliceBounds) {
  return engine(slice, pins).restore(slice, pins);
}
