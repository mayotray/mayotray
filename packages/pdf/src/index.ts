import { EngineError, HostError, loadEngine } from "@mayotray/host";

export const pdfWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_pdf.wasm", import.meta.url); } catch { return undefined; }
})();

export type PdfOptions = { wasm: WebAssembly.Module | BufferSource };
export type Block =
  | { kind: "text"; text: string; font?: "Helvetica" | "Helvetica-Bold" | "Times-Roman" | "Courier";
      size?: number; align?: "left" | "center" | "right" }
  | { kind: "callout"; text: string }
  | { kind: "rule" }
  | { kind: "pageBreak" }
  | { kind: "table"; headers: readonly string[]; rows: readonly (readonly string[])[]; right?: readonly number[] }
  | { kind: "bars"; labels: readonly string[]; values: readonly number[] }
  | { kind: "rect"; width: number; height: number };
type Source = "doc" | "ledger" | "slides" | "sheet";
type NativeDocument = {
  [K in Source]: { kind: K; snapshot: { engine: `mayotray.${K}/1`; schema: 1; tx: string; [key: string]: unknown } };
}[Source];
export type Document = { header?: string; footer?: string } & (
  | { kind: "layout"; blocks: readonly Block[] }
  | NativeDocument
);
export type PdfInspection = { pages: number; bytes: number };
export type PdfRender = { pages: number; bytes: Uint8Array<ArrayBuffer> };

const refusals = ["InvalidRequest", "InvalidSnapshot", "Unsupported", "LimitExceeded", "UnsupportedVersion"] as const;
export type PdfErrorCode = typeof refusals[number];

export class PdfError extends HostError {
  constructor(override readonly code: PdfErrorCode, options?: ErrorOptions) {
    super(code, {}, options);
    this.name = "PdfError";
  }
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
      reply = engine.run({ v: 1, op, document });
    } catch (cause) {
      if (cause instanceof TypeError) throw new PdfError("InvalidRequest", { cause });
      throw cause;
    }
    if (!reply.ok) {
      const code = refusals.find(candidate => candidate === reply.code);
      check(code && Object.keys(reply.details).length === 0);
      throw new PdfError(code);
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
