import { EngineError, HostError } from "@mayotray/host";
import { openEngine } from "./engine.js";
import type { DocErrorCode, DocErrorDetails, DocOptions } from "./engine.js";
import { check, fields, snapshot } from "./protocol.js";
import type { Snapshot } from "./types.js";

export const docxWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_doc_docx.wasm", import.meta.url); } catch { return undefined; }
})();
const refusals = ["InvalidZip", "InvalidPath", "MissingPart", "InvalidXml", "InvalidDocument", "Unsupported"] as const;
export type DocxErrorCode = DocErrorCode | typeof refusals[number];
export type DocxOptions = { partial?: boolean };
export type DocxLoss = { code: string; location: string; detail: string };
export type DocxImportResult = { snapshot: Snapshot; losses: DocxLoss[] };
export type DocxExportResult = { bytes: Uint8Array<ArrayBuffer>; losses: DocxLoss[] };

export class DocxError extends HostError {
  constructor(override readonly code: DocxErrorCode, override readonly details: DocErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "DocxError";
  }
}

function allowPartial(options: unknown): boolean {
  if (options === undefined) return false;
  if (options !== null && typeof options === "object" &&
      (Object.getPrototypeOf(options) === Object.prototype || Object.getPrototypeOf(options) === null)) {
    const keys = Reflect.ownKeys(options);
    if (keys.length === 0) return false;
    if (keys.length === 1 && keys[0] === "partial") {
      const descriptor = Object.getOwnPropertyDescriptor(options, "partial");
      if (descriptor?.enumerable && typeof descriptor.value === "boolean") return descriptor.value;
    }
  }
  throw new DocxError("InvalidRequest");
}

function losses(value: unknown, partial: boolean): value is DocxLoss[] {
  return Array.isArray(value) && (partial || value.length === 0) && value.every(item =>
    fields(item, "code", "location", "detail") && typeof item.code === "string" &&
    typeof item.location === "string" && typeof item.detail === "string");
}

function encode(bytes: Uint8Array | ArrayBuffer): string {
  if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) throw new DocxError("InvalidRequest");
  if (bytes.byteLength >= 6 * 1024 * 1024) throw new DocxError("LimitExceeded");
  const source = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  const chunks = [];
  const stride = 3 * 8192;
  for (let offset = 0; offset < source.length; offset += stride) {
    chunks.push(btoa(String.fromCharCode(...source.subarray(offset, offset + stride))));
  }
  return chunks.join("");
}

function decode(value: unknown): Uint8Array<ArrayBuffer> {
  check(typeof value === "string" && value.length > 0);
  let binary;
  try {
    binary = atob(value);
  } catch {
    throw new EngineError("EngineProtocol");
  }
  check(btoa(binary) === value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createDocxCodec(options: DocOptions) {
  const { info, call } = openEngine(options, "mayotray.doc.docx", ["export", "import"], DocxError, refusals);
  return {
    info,
    import(bytes: Uint8Array | ArrayBuffer, options?: DocxOptions): DocxImportResult {
      const partial = allowPartial(options);
      const value = call("import", { docxBase64: encode(bytes), partial });
      check(fields(value, "snapshot", "losses") && snapshot(value.snapshot) && losses(value.losses, partial));
      return { snapshot: value.snapshot, losses: value.losses };
    },
    export(snapshot: Snapshot, options?: DocxOptions): DocxExportResult {
      const partial = allowPartial(options);
      const value = call("export", { snapshot, partial });
      check(fields(value, "docxBase64", "losses") && losses(value.losses, partial));
      return { bytes: decode(value.docxBase64), losses: value.losses };
    },
  };
}

export type DocxCodec = ReturnType<typeof createDocxCodec>;
