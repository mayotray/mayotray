import type { Addr } from "@mayotray/sheet";
import { canonical, type Doc, type Revision } from "@mayotray/host";
import type { ElementRef, Endpoint, Scalar } from "@mayotray/link";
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
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref.trim());
  if (!match) throw new TrayError("InvalidEndpoint", { ref });
  const row = Number(match[2]);
  if (row > 1_048_576) throw new TrayError("InvalidEndpoint", { ref });
  return { sheetId: 1, row, col: parseColumn(match[1]!) };
}

export function a1(addr: Addr): string {
  return `${columnLetters(addr.col)}${addr.row}`;
}

export function addrOf(ref: CellRef): Addr {
  if (typeof ref === "string") return parseA1(ref);
  const sheetId = ref.sheetId ?? 1;
  if (!Number.isSafeInteger(sheetId) || sheetId < 1 || !Number.isInteger(ref.row) || ref.row < 1 ||
      ref.row > 1_048_576 || !Number.isInteger(ref.col) || ref.col < 1 || ref.col > 16_384) {
    throw new TrayError("InvalidEndpoint", { ref });
  }
  return { sheetId, row: ref.row, col: ref.col };
}

export function sheetCell(ref: CellRef): ElementRef {
  return { sheetCell: addrOf(ref) };
}

export function slotElement(kind: EngineKind, slotKey: string): ElementRef {
  if (kind === "sheet" || typeof slotKey !== "string" || !slotKey || slotKey.length > 128 || /[^\w./-]/.test(slotKey)) {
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

export function slotEdits(element: ElementRef, value: Scalar, sourceDoc: Doc, sourceRev: Revision, rebind = false) {
  const slotKey = slotKeyOf(element);
  const bind = { op: "bind", slot: { slotKey, sourceDoc, sourceRev, value } };
  return rebind ? [{ op: "unbind", slotKey }, bind] : [bind];
}

export function endpointOf(doc: Doc, element: ElementRef): Endpoint {
  return { doc, element };
}

export function resolveDecl(decl: EndpointDecl, kindOf: (doc: Doc) => EngineKind | undefined): Endpoint {
  const kind = kindOf(decl.doc);
  if (!kind) throw new TrayError("UnknownDocument", { doc: decl.doc });
  if (kind === "sheet" && decl.cell !== undefined && decl.slot === undefined) return endpointOf(decl.doc, sheetCell(decl.cell));
  if (kind !== "sheet" && decl.slot !== undefined && decl.cell === undefined) return endpointOf(decl.doc, slotElement(kind, decl.slot));
  throw new TrayError("InvalidEndpoint", { doc: decl.doc });
}

export function checkEndpoint(endpoint: Endpoint, kind: EngineKind) {
  const element = endpoint.element;
  const expected = kind === "sheet" && "sheetCell" in element
    ? sheetCell(element.sheetCell) : slotElement(kind, slotKeyOf(element));
  if (canonical(endpoint) !== canonical(endpointOf(endpoint.doc, expected))) throw new TrayError("InvalidEndpoint", { endpoint });
}

export async function sanitizeId(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  return `${value.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 20)}_${digest}`;
}

export async function linkId(source: Endpoint, target: Endpoint, explicit?: string): Promise<string> {
  if (explicit !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,85}$/.test(explicit)) throw new TrayError("InvalidRequest", { field: "id", actual: explicit });
    return explicit;
  }
  return sanitizeId(`link_${canonical([source, target])}`);
}
