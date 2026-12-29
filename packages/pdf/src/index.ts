import { EngineError, HostError, loadEngine } from "@mayotray/host";

export const pdfWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_pdf.wasm", import.meta.url); } catch { return undefined; }
})();

export type PdfOptions = { wasm: WebAssembly.Module | BufferSource };
export type PdfFont = { name: string; bytes: Uint8Array | string };
type Alignment = "left" | "center" | "right";
export type Block =
  | { kind: "text"; text: string; font?: string; size?: number; align?: Alignment }
  | { kind: "callout"; text: string; font?: string }
  | { kind: "rule" }
  | { kind: "pageBreak" }
  | { kind: "table"; headers: readonly string[]; rows: readonly (readonly string[])[]; right?: readonly number[];
      density?: "comfortable" | "compact"; font?: string }
  | { kind: "bars"; labels: readonly string[]; values: readonly number[]; font?: string }
  | { kind: "image"; bytes: Uint8Array | string; width: number; height: number; fit?: "contain";
      align?: Alignment; caption?: string; font?: string }
  | { kind: "rect"; width: number; height: number };
type Source = "doc" | "ledger" | "slides" | "sheet";
type NativeDocument = {
  [K in Source]: { kind: K; snapshot: { engine: `mayotray.${K}/1`; schema: 1; tx: string; [key: string]: unknown } };
}[Source];
export type Document = { header?: string; footer?: string; font?: string; fonts?: readonly PdfFont[] } & (
  | { kind: "layout"; blocks: readonly Block[] }
  | NativeDocument
);
export type PdfInspection = { pages: number; bytes: number };
export type PdfRender = { pages: number; bytes: Uint8Array<ArrayBuffer> };

const refusals = ["InvalidRequest", "InvalidSnapshot", "Unsupported", "LimitExceeded", "UnsupportedVersion"] as const;
export type PdfErrorCode = typeof refusals[number];

export class PdfError extends HostError {
  constructor(override readonly code: PdfErrorCode, options?: ErrorOptions, details: Record<string, unknown> = {}) {
    super(code, details, options);
    this.name = "PdfError";
  }
}

function bound(reason: string, observed: number, limit: number) {
  if (observed > limit) throw new PdfError("LimitExceeded", undefined, { reason, observed, limit });
}

function request(op: "inspect" | "render", source: Document) {
  let encoded = 0;
  function encode(bytes: Uint8Array | string, kind: "image" | "font") {
    if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) throw new PdfError("InvalidRequest");
    if (typeof bytes !== "string") bound(`${kind}Bytes`, bytes.length, (kind === "font" ? 4 : 2) * 1024 * 1024);
    encoded += typeof bytes === "string" ? bytes.length : Math.ceil(bytes.length / 3) * 4;
    bound("frameBytes", encoded, 8 * 1024 * 1024);
    if (typeof bytes === "string") return bytes;
    const chunks = [];
    const stride = 3 * 8192;
    for (let i = 0; i < bytes.length; i += stride) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + stride))));
    }
    return chunks.join("");
  }
  const { fonts, ...document } = source;
  if (document.kind === "layout") {
    bound("blocks", document.blocks.length, 4096);
    document.blocks = document.blocks.map(block => block.kind === "image"
      ? { ...block, bytes: encode(block.bytes, "image") } : block);
  }
  const frame = { v: 1, op, document };
  if (fonts === undefined) return frame;
  bound("fonts", fonts.length, 8);
  return { ...frame, fonts: fonts.map(font => ({ ...font, bytes: encode(font.bytes, "font") })) };
}

function validDetails(code: PdfErrorCode, details: Record<string, unknown>) {
  const count = Object.keys(details).length;
  if (!count) return true;
  const { reason, limit, observed, codePoint, font } = details;
  if (typeof reason !== "string" || !reason) return false;
  if (code === "LimitExceeded") return count === 3 && Number.isSafeInteger(observed) && Number.isSafeInteger(limit) &&
    typeof observed === "number" && typeof limit === "number" && observed > limit && limit >= 0;
  if (code === "Unsupported" && reason === "missingGlyph") return count === 3 && typeof font === "string" &&
    typeof codePoint === "number" && Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff;
  return count === 1 && (code === "InvalidRequest" || code === "Unsupported");
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new EngineError("EngineProtocol");
}

function summary(value: unknown, render: boolean): asserts value is PdfInspection & { pdfBase64?: unknown } {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === (render ? 3 : 2) &&
    "pages" in value && typeof value.pages === "number" && Number.isSafeInteger(value.pages) &&
    value.pages >= 1 && value.pages <= 256 &&
    "bytes" in value && typeof value.bytes === "number" && Number.isSafeInteger(value.bytes) && value.bytes > 0);
}

function decode(base64: unknown, length: number): Uint8Array<ArrayBuffer> {
  check(typeof base64 === "string" && base64.length === 4 * Math.ceil(length / 3));
  let binary;
  try {
    binary = atob(base64);
  } catch {
    throw new EngineError("EngineProtocol");
  }
  check(binary.length === length && btoa(binary) === base64 && binary.startsWith("%PDF-") && /%%EOF[\r\n]*$/.test(binary));
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createPdf({ wasm }: PdfOptions) {
  const engine = loadEngine(wasm, { kit: "mayotray.pdf" });
  check(["inspect", "render"].every(op => engine.info.capabilities.includes(op)));

  function call(op: "inspect" | "render", document: Document) {
    let reply;
    try {
      reply = engine.run(request(op, document));
    } catch (cause) {
      if (cause instanceof TypeError) throw new PdfError("InvalidRequest", { cause });
      throw cause;
    }
    if (!reply.ok) {
      const code = refusals.find(candidate => candidate === reply.code);
      check(code && validDetails(code, reply.details));
      throw new PdfError(code, undefined, reply.details);
    }
    const { value } = reply;
    summary(value, op === "render");
    return value;
  }

  return {
    info: () => engine.info,
    inspect(document: Document): PdfInspection {
      return call("inspect", document);
    },
    render(document: Document): PdfRender {
      const { pages, bytes, pdfBase64 } = call("render", document);
      return { pages, bytes: decode(pdfBase64, bytes) };
    },
  };
}

export type Pdf = ReturnType<typeof createPdf>;
