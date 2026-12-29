import { EngineError, HostError } from "@mayotray/host";
import { openEngine } from "./engine.js";
import type { SlidesErrorCode, SlidesErrorDetails } from "./engine.js";
import { check, fields, findings, snapshot } from "./protocol.js";
import type { Finding, SlidesOptions, Snapshot } from "./types.js";

export const slidesPptxWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_slides_pptx.wasm", import.meta.url); } catch { return undefined; }
})();
export { slidesPptxWasmUrl as pptxWasmUrl };
const refusals = ["InvalidZip", "InvalidPath", "MissingPart", "InvalidXml", "InvalidPresentation", "Unsupported"] as const;
export type PptxErrorCode = SlidesErrorCode | typeof refusals[number];
export type PptxOptions = { partial?: boolean };
export type PptxImportResult = { snapshot: Snapshot; losses: Finding[] };
export type PptxExportResult = { bytes: Uint8Array<ArrayBuffer>; losses: Finding[] };

function category(code: string) {
  switch (code) {
    case "UnsupportedPart": case "OrphanPart": case "UnsupportedRelationship": case "ExternalRelationship":
    case "StaleSnapshot": return "package";
    case "TableStyle": case "TableStyles": case "TableMerge": return "tables";
    case "MasterArtwork": case "LayoutArtwork": case "UnlistedTemplate": case "MultipleThemes":
    case "MissingLayout": case "MissingMaster": case "MissingPlaceholder": return "templates";
    case "Artwork": case "NotesArtwork": case "UnsupportedShape": case "UnsupportedGraphic":
    case "AssetSlot": case "PieSeries": case "UnlistedSlide": case "MissingGeometry": return "content";
    case "UnsupportedColor": case "UnsupportedBackground": case "TextBoxPaint": case "TransparentFill":
    case "PlainText": case "Alignment": case "MissingToken": case "FontSize": case "StrokeWidth":
    case "NegativeExtent": case "SlideSize": return "formatting";
    default: return "markup";
  }
}

export function summarizeLosses(losses: readonly Finding[]) {
  const categories = { package: 0, tables: 0, templates: 0, content: 0, formatting: 0, markup: 0 };
  const codes = new Map<string, number>();
  for (const { code } of losses) {
    categories[category(code)]++;
    codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  return { total: losses.length, categories, byCode: Object.fromEntries(codes) };
}

export class PptxError extends HostError {
  constructor(override readonly code: PptxErrorCode, override readonly details: SlidesErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "PptxError";
  }
}

function allowPartial(options: unknown): boolean {
  if (options === undefined || fields(options)) return false;
  if (fields(options, "partial")) {
    const partial = Object.getOwnPropertyDescriptor(options, "partial")?.value;
    if (typeof partial === "boolean") return partial;
  }
  throw new PptxError("InvalidRequest");
}

function encode(bytes: Uint8Array | ArrayBuffer): string {
  if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) throw new PptxError("InvalidRequest");
  if (bytes.byteLength >= 6 * 1024 * 1024) throw new PptxError("LimitExceeded");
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

export function createPptxCodec(options: SlidesOptions) {
  const { info, call } = openEngine(options, "mayotray.slides.pptx", ["import", "export"], PptxError, refusals);
  return {
    info,
    summarizeLosses,
    import(bytes: Uint8Array | ArrayBuffer, options?: PptxOptions): PptxImportResult {
      const partial = allowPartial(options);
      const value = call("import", { pptxBase64: encode(bytes), partial });
      check(fields(value, "snapshot", "losses") && snapshot(value.snapshot) && findings(value.losses) &&
        (partial || value.losses.length === 0));
      return { snapshot: value.snapshot, losses: value.losses };
    },
    export(snapshot: Snapshot, options?: PptxOptions): PptxExportResult {
      const partial = allowPartial(options);
      const value = call("export", { snapshot, partial });
      check(fields(value, "pptxBase64", "losses") && findings(value.losses) && (partial || value.losses.length === 0));
      return { bytes: decode(value.pptxBase64), losses: value.losses };
    },
  };
}

export type PptxCodec = ReturnType<typeof createPptxCodec>;
