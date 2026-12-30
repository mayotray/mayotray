import { isPortableTzVersion } from "@mayotray/host";
import type { Addr, Snapshot } from "./codec.js";

const cellErrors = new Set([
  "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A", "#NUM!", "#ERROR!", "#N/IMPL!", "#SPILL!", "#CALC!", "#CIRC!", "#NULL!",
]);

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function positive(value: unknown, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

export function address(value: unknown, ...extra: string[]): value is Addr & Record<string, unknown> {
  return fields(value, "sheetId", "row", "col", ...extra) && positive(value.sheetId, 0xffffffff) &&
    positive(value.row, 1048576) && positive(value.col, 16384);
}

function cellValue(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value[0] === "blank") return value.length === 1;
  if (value.length !== 2) return false;
  switch (value[0]) {
    case "boolean": return typeof value[1] === "boolean";
    case "text": return typeof value[1] === "string";
    case "number": return typeof value[1] === "string" && /^[0-9a-f]{16}$/.test(value[1]);
    case "error": return cellErrors.has(value[1]);
    default: return false;
  }
}

function revision(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

export const timeZone = /^(?:[A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_+.-]+)*|[+−-]\d\d(?::?\d\d)?)$/;

function context(value: unknown): boolean {
  if (!fields(value, "clockMs", "seed", "timeZone", "tzVersion") ||
      typeof value.clockMs !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(value.clockMs)) return false;
  const clock = BigInt(value.clockMs);
  return BigInt.asIntN(64, clock) === clock && revision(value.seed) && BigInt(value.seed) < (1n << 63n) &&
    typeof value.timeZone === "string" && timeZone.test(value.timeZone) && isPortableTzVersion(value.tzVersion);
}

export function snapshot(value: unknown): value is Snapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const extra = Object.hasOwn(value, "formats") ? ["formats"] : [];
  return fields(value, "schema", "engine", "tx", "calcTx", "ctx", "locale", "dateSystem", "sheets", "names", "cells", "spills", ...extra) &&
    value.schema === 1 && value.engine === "mayotray.sheet/1" && value.locale === "en" && value.dateSystem === "1900" &&
    revision(value.tx) && revision(value.calcTx) && context(value.ctx) &&
    Array.isArray(value.sheets) && value.sheets.length > 0 && value.sheets.every(sheet =>
      fields(sheet, "sheetId", "name") && positive(sheet.sheetId, 0xffffffff) && typeof sheet.name === "string") &&
    Array.isArray(value.names) && value.names.every(name =>
      name !== null && typeof name === "object" && !Array.isArray(name) &&
      fields(name, "name", "formula", ...(Object.hasOwn(name, "scope") ? ["scope"] : [])) &&
      typeof name.name === "string" && typeof name.formula === "string" &&
      (!Object.hasOwn(name, "scope") || positive(name.scope, 0xffffffff))) &&
    Array.isArray(value.cells) && value.cells.every(cell =>
      address(cell, "kind", "input", "anchor", "value") && cellValue(cell.value) &&
      (cell.kind === "spill" ? cell.input === null && address(cell.anchor) :
        (cell.kind === "literal" || cell.kind === "formula") && typeof cell.input === "string" && cell.anchor === null)) &&
    Array.isArray(value.spills) && value.spills.every(spill =>
      address(spill, "height", "width") && positive(spill.height, 1048576) && positive(spill.width, 16384)) &&
    (!Object.hasOwn(value, "formats") || (Array.isArray(value.formats) && value.formats.length > 0 && value.formats.every(fmt =>
      address(fmt, "format") && typeof fmt.format === "string" && fmt.format.length > 0 && fmt.format.length <= 255)));
}
