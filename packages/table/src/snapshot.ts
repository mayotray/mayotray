import { isPortableTzVersion } from "@mayotray/host";
import type { Snapshot } from "./types.js";

const engineId = "mayotray.table/1";

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function snapshot(value: unknown): value is Snapshot {
  if (!fields(value, "schema", "engine", "ctx", "tables", "tx") || !Array.isArray(value.tables)) return false;
  const { tables: _, ...meta } = value;
  return metadata(meta);
}

export function tx(value: unknown): value is string {
  return typeof value === "string" && !/[^0-9]/.test(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

export function metadata(value: unknown): value is Omit<Snapshot, "tables"> {
  return fields(value, "schema", "engine", "ctx", "tx") &&
    value.schema === 1 && value.engine === engineId && tx(value.tx) &&
    fields(value.ctx, "clockMs", "seed", "timeZone", "tzVersion") &&
    typeof value.ctx.clockMs === "string" && !/[^0-9-]/.test(value.ctx.clockMs) &&
    /^(0|-?[1-9][0-9]{0,18})$/.test(value.ctx.clockMs) &&
    BigInt.asIntN(64, BigInt(value.ctx.clockMs)) === BigInt(value.ctx.clockMs) &&
    tx(value.ctx.seed) && BigInt(value.ctx.seed) < (1n << 63n) &&
    value.ctx.timeZone === "UTC" && isPortableTzVersion(value.ctx.tzVersion);
}
