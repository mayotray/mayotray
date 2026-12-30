import type { Addr } from "@mayotray/sheet";
import type { Doc } from "@mayotray/host";
import type { ElementRef, Endpoint } from "@mayotray/link";
import { TrayError } from "./error.js";
import type { CellRef, EndpointDecl, EngineKind } from "./types.js";

const columns = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function columnLetters(col: number): string {
  if (!Number.isInteger(col) || col < 1 || col > 16384) throw new TrayError("InvalidEndpoint", { col });
  let n = col;
  let text = "";
  while (n > 0) {
    n -= 1;
    text = `${columns[n % 26]}${text}`;
    n = Math.floor(n / 26);
  }
  return text;
}

export function parseColumn(letters: string): number {
  const upper = letters.toUpperCase();
  let col = 0;
  for (const ch of upper) {
    const i = columns.indexOf(ch);
    if (i < 0) throw new TrayError("InvalidEndpoint", { letters });
    col = col * 26 + i + 1;
  }
  if (col < 1 || col > 16384) throw new TrayError("InvalidEndpoint", { letters });
  return col;
}

export function parseA1(ref: string): Addr {
  const match = /^(?:(?:'([^']+)'|([^'!]+))!)?\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref.trim());
  if (!match) throw new TrayError("InvalidEndpoint", { ref });
  const row = Number(match[4]);
  if (row > 1_048_576) throw new TrayError("InvalidEndpoint", { ref });
  return { sheetId: 1, row, col: parseColumn(match[3]!) };
}

export function a1(addr: Addr): string {
  return `${columnLetters(addr.col)}${addr.row}`;
}

export function addrOf(ref: CellRef): Addr {
  if (typeof ref === "string") return parseA1(ref);
  const sheetId = ref.sheetId ?? 1;
  if (!Number.isInteger(sheetId) || sheetId < 1 || !Number.isInteger(ref.row) || !Number.isInteger(ref.col)) {
    throw new TrayError("InvalidEndpoint", { ref });
  }
  return { sheetId, row: ref.row, col: ref.col };
}

export function sheetCell(ref: CellRef): ElementRef {
  return { sheetCell: addrOf(ref) };
}

export function slotElement(kind: EngineKind, slotKey: string): ElementRef {
  if (!slotKey || slotKey.length > 128 || /[^\w./-]/.test(slotKey)) {
    throw new TrayError("InvalidEndpoint", { slotKey });
  }
  const namespace = kind === "slides" ? "mayotray.slides" : "mayotray.doc";
  return { named: { namespace, key: `slot/${slotKey}` } };
}

export function slotKeyOf(element: ElementRef): string {
  if (!("named" in element) || !element.named.key.startsWith("slot/")) {
    throw new TrayError("InvalidEndpoint", { element });
  }
  return element.named.key.slice("slot/".length);
}

export function endpointOf(doc: Doc, element: ElementRef): Endpoint {
  return { doc, element };
}

export function resolveDecl(decl: EndpointDecl, kindOf: (doc: Doc) => EngineKind | undefined): Endpoint {
  if ("cell" in decl && decl.cell !== undefined) return endpointOf(decl.doc, sheetCell(decl.cell));
  const kind = kindOf(decl.doc);
  if (kind !== "slides" && kind !== "doc") throw new TrayError("InvalidEndpoint", { doc: decl.doc, slot: decl.slot });
  return endpointOf(decl.doc, slotElement(kind, decl.slot));
}

export function sanitizeId(value: string): string {
  const id = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 85);
  if (!id) throw new TrayError("InvalidRequest", { field: "id" });
  return id;
}

export function linkId(source: Endpoint, target: Endpoint, explicit?: string): string {
  if (explicit !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,85}$/.test(explicit)) throw new TrayError("InvalidRequest", { field: "id", actual: explicit });
    return explicit;
  }
  const label = (endpoint: Endpoint) => {
    if ("sheetCell" in endpoint.element) {
      const { sheetId, row, col } = endpoint.element.sheetCell;
      return `${endpoint.doc}_${sheetId}${a1({ sheetId, row, col })}`;
    }
    if ("named" in endpoint.element) return `${endpoint.doc}_${endpoint.element.named.key}`;
    return endpoint.doc;
  };
  return sanitizeId(`${label(source)}__${label(target)}`);
}
