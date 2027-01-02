import { buildDigest, canonical, reexecuteSlice, type ExecutableSlice, type SliceBounds } from "@mayotray/host";
import { createSheetKit, type Addr, type AuditSummary, type Snapshot, type Tier } from "@mayotray/sheet";
import { createXlsxCodec, XlsxRefusal, xlsxWasmUrl } from "@mayotray/sheet/xlsx";
import { context, digest, preview, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";
import { address, formatter, walk } from "./references.js";

function sheetModule(tier: Tier = "tier3_full") {
  return wasm(new URL(import.meta.resolve(`@mayotray/sheet/wasm/${tier}.wasm`)));
}

export function workbook() {
  return {
    kit: createSheetKit({ wasm: sheetModule() }),
    async reexecute(slice: ExecutableSlice<Snapshot>, pins: SliceBounds) {
      const builds = new Map<string, ReturnType<typeof createSheetKit>>();
      for (const tier of ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const) {
        const module = sheetModule(tier);
        builds.set(await buildDigest(module), createSheetKit({ wasm: module }));
      }
      return reexecuteSlice(slice, pins, id => {
        const kit = builds.get(id);
        requireDomain(kit, "BuildMismatch");
        return kit;
      });
    },
  };
}

function importWorkbook(bytes: Uint8Array, partial: boolean) {
  const codec: {
    import(input: Uint8Array, ctx: typeof context, options: { partial: boolean }):
      { snapshot: Snapshot; staleFormulaCells: readonly Addr[]; losses?: readonly Row[] };
  } = createXlsxCodec({ wasm: wasm(xlsxWasmUrl) });
  try {
    return codec.import(bytes, context, { partial });
  } catch (error) {
    if (error instanceof XlsxRefusal && error.code === "StaleFormulaCache") {
      requireDomain(false, "Missing or stale XLSX formula caches; use --partial to recalculate");
    }
    throw error;
  }
}

function editSheet(state: Snapshot, edit: string, kit: ReturnType<typeof createSheetKit>, args: Options): Report {
  const sep = edit.indexOf("=");
  requireInput(sep > 0, "Expected --set A1=INPUT");
  const target = address(state, edit.slice(0, sep));
  const { state: result, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: state.ctx,
    edits: [{ op: "set", ...target, input: edit.slice(sep + 1) }] });
  const ref = formatter(state);
  const old = new Map(state.cells.map(c => [ref(c), c]));
  const next = new Map(result.cells.map(c => [ref(c), c]));
  const items = [];
  let newErrors = 0;
  for (const cell of new Set([...old.keys(), ...next.keys()])) {
    const before = old.get(cell) ?? null;
    const after = next.get(cell) ?? null;
    if (canonical(before) === canonical(after)) continue;
    if (after?.value[0] === "error" && (before?.value[0] !== "error" || before.value[1] !== after.value[1])) newErrors++;
    items.push({ cell, before, after });
  }
  return { ...preview(state, diff, () => sheet(result, { ...args, verb: "audit" }), items),
    summary: `sheet · preview ${ref(target)}`, counts: { affected: items.length, newErrors } };
}

function auditReport(summary: AuditSummary, ref: ReturnType<typeof formatter>, base: { digest: string; losses: Row[] }): Report {
  const members = new Map(summary.cycles.flatMap((group, i) => group.map(addr => [ref(addr), i + 1] as const)));
  const items = summary.items.map(item => {
    const cell = ref(item);
    return { cell, input: item.input, error: item.error, cycle: members.get(cell) ?? null };
  });
  return { ...base, summary: "sheet · recalculated", items,
    counts: { cells: summary.cells, errors: items.length, cycles: summary.cycles.length },
    ...(items.length && { severity: "error" }) };
}

export function sheet(input: Snapshot | Uint8Array, args: Options): Report {
  const kit = createSheetKit({ wasm: sheetModule() });
  let state: Snapshot;
  const losses: Row[] = [];
  if (input instanceof Uint8Array) {
    const { snapshot, staleFormulaCells, losses: reported } = importWorkbook(input, !!args.partial);
    state = snapshot;
    if (reported) for (const loss of reported) losses.push(loss);
    else if (staleFormulaCells.length) {
      requireDomain(args.partial, "Missing or stale XLSX formula caches; use --partial to recalculate");
      losses.push({ reason: args.verb === "inspect" ? "Missing or stale caches" : "Missing or stale caches recalculated",
        count: staleFormulaCells.length,
        examples: staleFormulaCells.slice(0, 5).map(formatter(state)) });
    }
  } else state = input;
  const summary = args.verb === "audit" ? kit.auditSummary({ state }) : null;
  if (!summary) kit.validate({ state });
  const base = { digest: digest(state), losses };
  const ref = formatter(state);
  if (summary) return auditReport(summary, ref, base);
  if (args.verb === "inspect") {
    const items = state.sheets.map(s => ({ ...s, rows: 0, columns: 0, cells: 0 }));
    const dimensions = new Map(items.map(s => [s.sheetId, s]));
    for (const cell of state.cells) {
      const tab = dimensions.get(cell.sheetId)!;
      tab.rows = Math.max(tab.rows, cell.row);
      tab.columns = Math.max(tab.columns, cell.col);
      tab.cells++;
    }
    return { ...base, summary: `sheet · tx ${state.tx}`, items, counts: { sheets: items.length, cells: state.cells.length,
      formulas: state.cells.filter(c => c.kind === "formula").length, names: state.names.length } };
  }
  const ctx = state.ctx;
  const baseTx = String(BigInt(state.calcTx) > 0n ? BigInt(state.calcTx) - 1n : 0n);
  const source = { ...kit.init({ ctx, names: [] }).state, tx: baseTx, calcTx: baseTx };
  const { state: calculated } = kit.transition({ state: source, baseTx, ctx, target: state });
  if (args.verb === "preview") return { ...editSheet({ ...calculated, tx: state.tx }, args.set!, kit, args), ...base };
  if (args.verb !== "audit") {
    const result = walk(calculated, args);
    return { ...base, ...result, losses: [...losses, ...result.losses ?? []] };
  }
  const { cycles } = kit.integrity({ state: calculated });
  const members = new Set(cycles.flatMap(group => group.map(ref)));
  const items = calculated.cells.flatMap(c => c.value[0] === "error" || members.has(ref(c)) ?
    [{ ...c, error: c.value[0] === "error" ? c.value[1] : "#CIRC!" as const }] : []);
  return auditReport({ cells: calculated.cells.length, cycles, items }, ref, base);
}
