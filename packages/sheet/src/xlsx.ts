import { address, fields, snapshot } from "./snapshot.js";
import { canonical, checkEngineExports, EngineError, HostError, parseCanonical, resolveBuild, run } from "@mayotray/host";
import type { Ctx } from "@mayotray/host";
import type { Addr, Snapshot } from "./codec.js";
import type { WasmSource } from "./kit.js";

export const xlsxWasmUrl = (() => {
  try { return new URL("./wasm/sheet_xlsx.wasm", import.meta.url); } catch { return undefined; }
})();

const frameLimit = 8 * 1024 * 1024;
const initialCapacity = 64 * 1024;
const base64ChunkBytes = 3 * 8192;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const engine = "mayotray.sheet.xlsx/1";
const entrypoint = "mayotray_sheet_xlsx_run";
const refusalCodes = new Set([
  "InvalidRequest", "UnsupportedVersion", "InvalidContext", "InvalidZip", "InvalidPath", "LimitExceeded",
  "MissingPart", "InvalidXml", "InvalidWorkbook", "InvalidSheet", "InvalidCell", "InvalidReference",
  "InvalidSharedString", "InvalidSpill", "StaleFormulaCache", "UnknownNumberFormat", "Unsupported",
]);

export class XlsxRefusal extends HostError {
  constructor(code: string) {
    super(code);
    this.name = "XlsxRefusal";
  }
}

export type XlsxOptions = { partial?: boolean };
export type XlsxLoss = { code: "StaleFormulaCache" | "UnknownNumberFormat"; location: string; detail: string };
type XlsxBytes = ArrayBuffer | Uint8Array;
export type XlsxImportInput = XlsxOptions & { bytes: XlsxBytes; ctx: Ctx };
export type XlsxImportResult = { snapshot: Snapshot; staleFormulaCells: Addr[] };
export type XlsxImportReport = XlsxImportResult & { losses: XlsxLoss[] };
export type XlsxExportResult = { bytes: ArrayBuffer; losses: XlsxLoss[] };

export interface XlsxCodec {
  info(): { abi: 1; engine: typeof engine };
  export(snapshot: Snapshot, options?: undefined): ArrayBuffer;
  export(snapshot: Snapshot, options: XlsxOptions): XlsxExportResult;
  export(snapshot: Snapshot, options: XlsxOptions | undefined): ArrayBuffer | XlsxExportResult;
  import(input: XlsxImportInput): XlsxImportReport;
  import(bytes: XlsxBytes, ctx: Ctx, options?: undefined): XlsxImportResult;
  import(bytes: XlsxBytes, ctx: Ctx, options: XlsxOptions): XlsxImportReport;
  import(bytes: XlsxBytes, ctx: Ctx, options: XlsxOptions | undefined): XlsxImportResult & { losses?: XlsxLoss[] };
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new EngineError("EngineProtocol");
}

function cellLocation({ sheetId, row, col }: Addr): string {
  return `sheet:${sheetId}/R${row}C${col}`;
}

function staleCache(addr: Addr): XlsxLoss {
  return {
    code: "StaleFormulaCache",
    location: cellLocation(addr),
    detail: "Formula or array result cache missing or stale; the cached result was kept blank.",
  };
}

function allowPartial(options: XlsxOptions | undefined): boolean {
  if (options === undefined) return false;
  if (options !== null && typeof options === "object" && !Array.isArray(options)) {
    const keys = Object.keys(options);
    if (keys.length === 0) return false;
    if (keys.length === 1 && keys[0] === "partial" &&
        (options.partial === undefined || typeof options.partial === "boolean")) return options.partial === true;
  }
  throw new XlsxRefusal("InvalidRequest");
}

function encodeZip(bytes: Uint8Array): string {
  if (Math.ceil(bytes.length / 3) * 4 > frameLimit) throw new XlsxRefusal("LimitExceeded");
  const chunks = [];
  for (let i = 0; i < bytes.length; i += base64ChunkBytes) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + base64ChunkBytes))));
  }
  return chunks.join("");
}

function decodeZip(value: unknown): ArrayBuffer {
  check(typeof value === "string" && value.length > 0);
  const bytes = atob(value);
  check(btoa(bytes) === value);
  const output = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) output[i] = bytes.charCodeAt(i);
  return output.buffer;
}

export function createXlsxCodec(options: { wasm: WasmSource }): XlsxCodec;
export function createXlsxCodec(module: WebAssembly.Module): XlsxCodec;
export function createXlsxCodec(source: WebAssembly.Module | { wasm: WasmSource }): XlsxCodec {
  const module = resolveBuild("wasm" in source ? source.wasm : source);
  checkEngineExports(module, entrypoint);

  function call<T>(frame: object, result: (value: unknown) => T): T {
    let request: Uint8Array;
    try {
      request = encoder.encode(canonical({ v: 1, ...frame }));
    } catch {
      throw new XlsxRefusal("InvalidRequest");
    }
    if (request.length > frameLimit) throw new XlsxRefusal("LimitExceeded");
    try {
      const reply = parseCanonical(decoder.decode(run(module, request, { entrypoint, initialOutputCapacity: initialCapacity })));
      if (fields(reply, "v", "ok", "value") && reply.ok === true) return result(reply.value);
      check(fields(reply, "v", "ok", "code", "details") && reply.ok === false &&
        typeof reply.code === "string" && refusalCodes.has(reply.code) && fields(reply.details));
      throw new XlsxRefusal(reply.code);
    } catch (error) {
      if (error instanceof XlsxRefusal || error instanceof EngineError) throw error;
      if (error instanceof RangeError) throw new EngineError("ResourceExhausted");
      throw new EngineError("EngineProtocol");
    }
  }

  function exportWorkbook(snapshot: Snapshot, options?: undefined): ArrayBuffer;
  function exportWorkbook(snapshot: Snapshot, options: XlsxOptions): XlsxExportResult;
  function exportWorkbook(snapshot: Snapshot, options: XlsxOptions | undefined): ArrayBuffer | XlsxExportResult;
  function exportWorkbook(snapshot: Snapshot, options?: XlsxOptions): ArrayBuffer | XlsxExportResult {
    const partial = allowPartial(options);
    const exported = call({ op: "export", snapshot, ...(partial && { partial }) }, value => {
      check(fields(value, "xlsxBase64") || fields(value, "xlsxBase64", "staleFormulaCells"));
      const stale = "staleFormulaCells" in value ? value.staleFormulaCells : [];
      check(Array.isArray(stale) && stale.every(addr => address(addr)));
      if (stale.length && !partial) throw new XlsxRefusal("StaleFormulaCache");
      return { bytes: decodeZip(value.xlsxBase64), losses: stale.map(staleCache) };
    });
    return options === undefined ? exported.bytes : exported;
  }

  function importWorkbook(input: XlsxImportInput): XlsxImportReport;
  function importWorkbook(bytes: XlsxBytes, ctx: Ctx, options?: undefined): XlsxImportResult;
  function importWorkbook(bytes: XlsxBytes, ctx: Ctx, options: XlsxOptions): XlsxImportReport;
  function importWorkbook(bytes: XlsxBytes, ctx: Ctx, options: XlsxOptions | undefined): XlsxImportResult & { losses?: XlsxLoss[] };
  function importWorkbook(input: XlsxBytes | XlsxImportInput, context?: Ctx, options?: XlsxOptions):
    XlsxImportResult & { losses?: XlsxLoss[] } {
    let bytes: XlsxBytes;
    let ctx: Ctx;
    if (context === undefined) {
      if (input === null || typeof input !== "object" ||
          !fields(input, "bytes", "ctx", ...(Object.hasOwn(input, "partial") ? ["partial"] : []))) {
        throw new XlsxRefusal("InvalidRequest");
      }
      const { bytes: source, ctx: importContext, ...importOptions } = input as XlsxImportInput;
      bytes = source;
      ctx = importContext;
      options = importOptions;
    } else {
      bytes = input as XlsxBytes;
      ctx = context;
    }
    const partial = allowPartial(options);
    const xlsxBase64 = encodeZip(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    const imported = call({ op: "import", xlsxBase64, ctx }, value => {
      check((fields(value, "snapshot", "staleFormulaCells") || fields(value, "snapshot", "staleFormulaCells", "unknownFormats")) &&
        snapshot(value.snapshot) &&
        Array.isArray(value.staleFormulaCells) && value.staleFormulaCells.every(addr => address(addr)));
      const formats = "unknownFormats" in value ? value.unknownFormats : [];
      check(Array.isArray(formats));
      const formatLosses = formats.map((format): XlsxLoss => {
        check(fields(format, "addr", "id") && address(format.addr) &&
          typeof format.id === "string" && /^(0|[1-9]\d{0,19})$/.test(format.id));
        return { code: "UnknownNumberFormat", location: cellLocation(format.addr),
          detail: `Number format ID ${format.id} is not defined or supported; the cell uses General.` };
      });
      if (formatLosses.length && !partial) throw new XlsxRefusal("UnknownNumberFormat");
      if (value.staleFormulaCells.length && !partial) throw new XlsxRefusal("StaleFormulaCache");
      return { snapshot: value.snapshot, staleFormulaCells: value.staleFormulaCells,
        losses: [...value.staleFormulaCells.map(staleCache), ...formatLosses] };
    });
    return options === undefined ? { snapshot: imported.snapshot, staleFormulaCells: imported.staleFormulaCells } : imported;
  }

  return {
    info() {
      return call({ op: "info" }, value => {
        check(fields(value, "abi", "engine") && value.abi === 1 && value.engine === engine);
        return { abi: 1, engine };
      });
    },
    export: exportWorkbook,
    import: importWorkbook,
  };
}
