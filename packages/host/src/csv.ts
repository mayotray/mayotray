import type { Ctx } from "./types.js";
import { EngineError, loadEngine } from "./wasm.js";
import { HostError } from "./integrity.js";

const lossCodes = [
  "Utf8Bom", "RaggedRow", "FormulaInjection", "OmittedSheet", "DefinedName", "Spill", "FormulaCache", "CellError",
  "AdditionalTable", "RowIdentity", "SavedView", "ColumnConstraints", "EmptyText", "UnsupportedColumn",
] as const;
const refusalCodes = [
  ...lossCodes, "InvalidUtf8", "InvalidHeader", "InvalidRequest", "InvalidContext", "InvalidColumns", "InvalidValue",
  "MalformedCsv", "LimitExceeded", "EmptyGrid", "EmptyTable", "InvalidScale", "InvalidSheet", "InvalidSnapshot",
  "InvalidTable", "TableNotFound", "UnsupportedVersion",
] as const;
export type CsvErrorCode = typeof refusalCodes[number];
export type CsvLoss = { code: typeof lossCodes[number]; location: string; detail: string };
export type CsvOptions = { partial?: boolean; delimiter?: "," | ";" | "\t" };
export type CsvWindowOptions = CsvOptions & { header?: boolean; offset?: number; limit?: number };
export type CsvWindow = { header: string[]; rows: string[][]; total: number; width: number; losses: CsvLoss[] };
export type CsvInput = ArrayBuffer | Uint8Array | string;
export type CsvSource = { wasm: WebAssembly.Module | BufferSource };
export type CsvExport = { bytes: Uint8Array<ArrayBuffer>; losses: CsvLoss[] };

export class CsvRefusal extends HostError {
  declare readonly code: CsvErrorCode;

  constructor(code: CsvErrorCode, readonly location = "/", readonly detail: string = code) {
    super(code, { location, detail });
    this.name = "CsvRefusal";
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const maxBytes = 1_048_576;
const defaultCtx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

function text(input: CsvInput): string {
  if (typeof input === "string") {
    if (input.length > maxBytes || encoder.encode(input).length > maxBytes) throw new CsvRefusal("LimitExceeded");
    if (!input.isWellFormed()) throw new CsvRefusal("InvalidUtf8");
    return input;
  }
  if (!(input instanceof Uint8Array || input instanceof ArrayBuffer)) throw new CsvRefusal("InvalidRequest");
  if (input.byteLength > maxBytes) throw new CsvRefusal("LimitExceeded");
  try {
    return decoder.decode(input);
  } catch {
    throw new CsvRefusal("InvalidUtf8");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

function settings<T extends CsvOptions>(options: T, defaults: object) {
  if (!record(options) || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw new CsvRefusal("InvalidRequest");
  const values = { partial: false, delimiter: ",", ...defaults };
  for (const key of Reflect.ownKeys(options)) {
    const property = Object.getOwnPropertyDescriptor(options, key);
    if (!Object.hasOwn(values, key) || !property?.enumerable || !Object.hasOwn(property, "value") ||
        property.value === undefined || property.value === null) throw new CsvRefusal("InvalidRequest");
    Object.defineProperty(values, key, property);
  }
  if (typeof values.partial !== "boolean" || ![",", ";", "\t"].includes(values.delimiter)) throw new CsvRefusal("InvalidRequest");
  return values;
}

function validLoss(value: unknown): value is CsvLoss {
  return record(value) && Object.keys(value).length === 3 && lossCodes.some(code => code === value.code) &&
    typeof value.location === "string" && typeof value.detail === "string";
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(cell => typeof cell === "string");
}

export function openCsv<Snapshot, Options extends CsvOptions>(
  { wasm }: CsvSource, domain: "Table" | "Sheet", snapshot: (value: unknown) => value is Snapshot,
) {
  const engine = loadEngine(wasm, { kit: "mayotray.csv" });
  const { info } = engine;
  check(!info.hooks.length &&
    info.capabilities.join(",") === "exportSheet,exportTable,importSheet,importTable,scan");
  const table = domain === "Table";

  function call(op: string, options: { partial: boolean }, data: object) {
    let reply;
    try {
      reply = engine.run({ v: 1, op, ...options, ...data });
    } catch (error) {
      if (error instanceof TypeError) throw new CsvRefusal("InvalidRequest");
      throw error;
    }
    if (!reply.ok) {
      const { location, detail } = reply.details;
      if (reply.code === "LimitExceeded" && !Object.keys(reply.details).length) throw new CsvRefusal(reply.code);
      const code = refusalCodes.find(item => item === reply.code);
      check(code && Object.keys(reply.details).length === 2 && typeof location === "string" && typeof detail === "string");
      throw new CsvRefusal(code, location, detail);
    }
    const value = reply.value;
    check(record(value) && Array.isArray(value.losses) && value.losses.every(validLoss) &&
      (options.partial || value.losses.length === 0) && Object.keys(value).length === (op === "scan" ? 5 : 2));
    return { value, losses: value.losses as CsvLoss[] };
  }

  return {
    info,
    scan(input: CsvInput, options: CsvWindowOptions = {}): CsvWindow {
      const config = settings(options, { header: table, offset: 0, limit: 50 });
      const { value, losses } = call("scan", config, { text: text(input) });
      const { rows, header, total, width } = value;
      check(typeof width === "number" && width > 0 && width <= 256 && strings(header) &&
        (header.length === 0 || header.length === width) && typeof total === "number" && total >= 0 &&
        total <= 10_000 && Array.isArray(rows) && rows.length <= 256 && rows.length <= total &&
        rows.every(row => strings(row) && row.length === width));
      return { header, rows, total, width, losses };
    },
    import(input: CsvInput, options?: Options & { ctx?: Ctx }): { snapshot: Snapshot; losses: CsvLoss[] } {
      const defaults = table ? { tableName: "Table1", header: true, columns: [] } : { sheetName: "Sheet1" };
      const config = settings(options === undefined ? {} : options, { ...defaults, ctx: defaultCtx });
      const { value, losses } = call(`import${domain}`, config, { text: text(input) });
      check(snapshot(value.snapshot));
      return { snapshot: value.snapshot, losses };
    },
    export(state: Snapshot, options?: Options): CsvExport {
      const defaults = table ? { tableName: "", header: true, columns: [] } : { sheetName: "" };
      const config = settings(options === undefined ? {} : options, defaults);
      const { value, losses } = call(`export${domain}`, config, { snapshot: state });
      check(typeof value.text === "string" && value.text.endsWith("\r\n"));
      const bytes = encoder.encode(value.text);
      check(bytes.length <= maxBytes);
      return { bytes, losses };
    },
  };
}
