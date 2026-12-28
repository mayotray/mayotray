import { canonical, createWasmBrainPort, EngineError, HostError, loadEngine, resolveBuild, run } from "@mayotray/host";
import type { BrainPort, Ctx, Kit, Tx } from "@mayotray/host";
import { fromRows, toRows } from "./codec.js";
import type { Addr, CellError, Edit, MutationDiff, Name, Snapshot, Value } from "./codec.js";

export type Tier = "tier0_calc" | "tier1_table" | "tier2_finance" | "tier3_full";
export type WasmSource = WebAssembly.Module | BufferSource;
export type Info = { abi: 1; engine: "mayotray.sheet/1"; schema: 1; tier: Tier; tzVersion: "2026e" };

export interface SheetKit extends Kit<Snapshot, Edit, MutationDiff, Name> {
  info(): Info;
  integrity(input: { state: Snapshot }): { cycles: Addr[][] };
  read(input: Addr & { state: Snapshot; height: number; width: number }): { tx: Tx; rows: Value[][] };
}

export class Refusal extends HostError {
  constructor(code: string, details: Record<string, unknown>) {
    super(code, details);
    this.name = "Refusal";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const errors: ReadonlySet<string> = new Set<CellError>([
  "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A", "#NUM!", "#ERROR!", "#N/IMPL!", "#SPILL!", "#CALC!", "#CIRC!", "#NULL!",
]);

function check(valid: unknown): asserts valid {
  if (!valid) throw new EngineError("EngineProtocol");
}

function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function tx(value: unknown): value is Tx {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function context(value: unknown): value is Ctx {
  if (!fields(value, "clockMs", "seed", "timeZone", "tzVersion") ||
      typeof value.clockMs !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(value.clockMs)) return false;
  const clock = BigInt(value.clockMs);
  return BigInt.asIntN(64, clock) === clock && tx(value.seed) && BigInt(value.seed) < (1n << 63n) &&
    typeof value.timeZone === "string" && /^(?:[A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_+.-]+)*|[+−-]\d\d(?::?\d\d)?)$/.test(value.timeZone) &&
    value.tzVersion === "2026e";
}

function positive(value: unknown, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

function address(value: unknown, ...extra: string[]): value is Addr & Record<string, unknown> {
  return fields(value, "sheetId", "row", "col", ...extra) && positive(value.sheetId, 4294967295) &&
    positive(value.row, 1048576) && positive(value.col, 16384);
}

function hex(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
}

function cellValue(value: unknown): value is Value {
  if (!Array.isArray(value)) return false;
  if (value[0] === "blank") return value.length === 1;
  if (value.length !== 2) return false;
  switch (value[0]) {
    case "number": return hex(value[1]);
    case "boolean": return typeof value[1] === "boolean";
    case "text": return typeof value[1] === "string" && value[1].length <= 65534 && [...value[1]].length <= 32767;
    case "error": return errors.has(value[1]);
    default: return false;
  }
}

function sheets(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(sheet =>
    fields(sheet, "sheetId", "name") && positive(sheet.sheetId, 4294967295) &&
    typeof sheet.name === "string" && /^[^\\/*?:\[\]]{1,31}$/u.test(sheet.name));
}

function names(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => fields(item, "name", "formula") &&
    typeof item.name === "string" && item.name !== "" && typeof item.formula === "string" && item.formula !== "");
}

function cell(value: unknown): boolean {
  if (!address(value, "input", "kind", "value", "anchor") || !cellValue(value.value)) return false;
  if (value.kind === "spill") return value.input === null && address(value.anchor);
  return (value.kind === "literal" || value.kind === "formula") && value.anchor === null &&
    typeof value.input === "string" && value.input !== "";
}

function snapshot(value: unknown): value is Snapshot {
  return fields(value, "schema", "engine", "tx", "calcTx", "ctx", "locale", "dateSystem", "sheets", "names", "cells", "spills") &&
    value.schema === 1 && value.engine === "mayotray.sheet/1" && value.locale === "en" && value.dateSystem === "1900" &&
    tx(value.tx) && tx(value.calcTx) && context(value.ctx) && sheets(value.sheets) && names(value.names) &&
    Array.isArray(value.cells) && value.cells.every(cell) &&
    Array.isArray(value.spills) && value.spills.every(spill => address(spill, "height", "width") &&
      positive(spill.height, 1048576) && positive(spill.width, 16384));
}

function changes(value: unknown): boolean {
  return Array.isArray(value) && value.every(change => address(change, "before", "after", "formulaHash") &&
    cellValue(change.before) && cellValue(change.after) && (change.formulaHash === null || hex(change.formulaHash)));
}

function diff(value: unknown): value is MutationDiff {
  return fields(value, "v", "baseTx", "tx", "changedInputs", "recomputedDependents",
    "sheetsBefore", "sheetsAfter", "namesBefore", "namesAfter") && value.v === 1 && tx(value.baseTx) && tx(value.tx) &&
    changes(value.changedInputs) && changes(value.recomputedDependents) && sheets(value.sheetsBefore) &&
    sheets(value.sheetsAfter) && names(value.namesBefore) && names(value.namesAfter);
}

function refusal(code: string, details: Record<string, unknown>): boolean {
  switch (code) {
    case "InvalidRequest": case "UnsupportedVersion": case "InvalidContext": case "EngineMismatch":
      return fields(details);
    case "Conflict":
      return fields(details, "headTx") && tx(details.headTx);
    case "InvalidEdit": case "FormulaNestingExceeded": case "LimitExceeded": case "CapabilityNotInstalled": {
      const keys = [];
      if (code === "CapabilityNotInstalled") {
        const tier = details.requiredTier;
        if (tier !== "tier1_table" && tier !== "tier2_finance" && tier !== "tier3_full") return false;
        keys.push("requiredTier");
      }
      if (Object.hasOwn(details, "editIndex")) {
        if (details.editIndex !== 0 && !positive(details.editIndex, 4095)) return false;
        keys.push("editIndex");
      }
      return fields(details, ...keys);
    }
    default: return false;
  }
}

function call(module: WebAssembly.Module, op: string, input: object): unknown {
  if (!input || typeof input !== "object" || Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) {
    throw new Refusal("InvalidRequest", {});
  }
  let bytes;
  try {
    const frame = Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input));
    bytes = encoder.encode(canonical(frame));
  } catch {
    throw new Refusal("InvalidRequest", {});
  }
  const reply = JSON.parse(decoder.decode(run(module, bytes))) as
    | { ok: true; value: unknown }
    | { ok: false; code: string; details: Record<string, unknown> };
  if (!reply.ok) {
    check(refusal(reply.code, reply.details));
    throw new Refusal(reply.code, reply.details);
  }
  return reply.value;
}

export function createSheetKit(options: { wasm: WasmSource }): SheetKit;
export function createSheetKit(wasm: WasmSource): SheetKit;
export function createSheetKit(source: WasmSource | { wasm: WasmSource }): SheetKit {
  const wasm = "wasm" in source ? source.wasm : source;
  const module = resolveBuild(wasm);
  function genesis(op: "init" | "fork", input: { ctx: Ctx } | { state: Snapshot }) {
    const value = call(module, op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    const source = "state" in input ? input.state : input;
    check(value.state.calcTx === ("calcTx" in source ? source.calcTx : "0") &&
      canonical(value.state.ctx) === canonical(source.ctx));
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: { state: Snapshot; baseTx: Tx; ctx: Ctx }) {
    const value = call(module, op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && diff(value.diff) &&
      value.diff.baseTx === input.baseTx && value.diff.baseTx === input.state.tx &&
      value.diff.tx === value.state.tx && value.state.calcTx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n && canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info() {
      const { info: value } = loadEngine(module, { engine: "mayotray.sheet/1" });
      check(value.tzVersion === "2026e" &&
        (value.tier === "tier0_calc" || value.tier === "tier1_table" || value.tier === "tier2_finance" ||
          value.tier === "tier3_full"));
      return value as Info;
    },
    init: input => genesis("init", input),
    validate(input) {
      const value = call(module, "validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    validateDiff: diff,
    fork: input => genesis("fork", input),
    integrity(input) {
      const value = call(module, "integrity", input);
      check(fields(value, "cycles") && Array.isArray(value.cycles) && value.cycles.every(group =>
        Array.isArray(group) && group.length > 0 && group.every(item => address(item))));
      return { cycles: value.cycles };
    },
    read(input) {
      const value = call(module, "read", input);
      check(fields(value, "tx", "rows") && tx(value.tx) && value.tx === input.state.tx &&
        Array.isArray(value.rows) && value.rows.length === input.height &&
        value.rows.every(row => Array.isArray(row) && row.length === input.width && row.every(cellValue)));
      return { tx: value.tx, rows: value.rows };
    },
    toRows,
    fromRows,
  };
}

export function createBrainPort(options: { wasm: WasmSource }): BrainPort;
export function createBrainPort(module: WebAssembly.Module): BrainPort;
export function createBrainPort(source: WebAssembly.Module | { wasm: WasmSource }): BrainPort {
  return createWasmBrainPort(source);
}
