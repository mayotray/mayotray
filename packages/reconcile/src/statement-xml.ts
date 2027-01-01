import { byteLength, check, field, invalidXml, maxBytes, StatementError, type StatementLoss } from "./statement.js";

export type Element = {
  name: string;
  text: string;
  children: Element[];
  currency?: string;
};

const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
const entity = /&(#x[0-9A-Fa-f]{1,8}|#\d{1,8}|[A-Za-z]{1,32});/y;

function decode(value: string, sgml: boolean): string {
  let start = 0;
  let text = "";
  for (let at = value.indexOf("&"); at >= 0; at = value.indexOf("&", start)) {
    text += value.slice(start, at);
    entity.lastIndex = at;
    const name = entity.exec(value)?.[1];
    if (name?.startsWith("#")) {
      const point = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      check(point <= 0x10ffff && !invalidXml.test(String.fromCodePoint(point)), "character reference", "InvalidXml");
      text += String.fromCodePoint(point);
    } else if (name) {
      const decoded = entities.get(name);
      check(decoded, "entity", "InvalidXml");
      text += decoded;
    } else {
      check(sgml && value[at + 1] !== "#", "ampersand", "InvalidXml");
      text += "&";
    }
    start = name ? entity.lastIndex : at + 1;
  }
  return text + value.slice(start);
}

const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
const ofxNamespace = "http://ofx.net/types/2003/04";
const maxElements = 131072;
const qualified = /[A-Za-z_][A-Za-z0-9_.-]{0,63}(?::[A-Za-z_][A-Za-z0-9_.-]{0,63})?/y;
const whitespace = /[ \t\r\n]+/y;
type Frame = { element: Element; tag: string; scope: Record<string, string> };

function sgmlHeader(source: string): string {
  const end = source.indexOf("<");
  check(end > 0 && end <= 4096, "OFX header");
  const headers = new Map<string, string>();
  for (const line of source.slice(0, end).trim().split("\n")) {
    const header = /^([A-Z]+):[ \t]*(\S+)$/.exec(line.trim());
    check(header && !headers.has(header[1]!), "OFX header");
    headers.set(header[1]!, header[2]!);
  }
  check(headers.get("OFXHEADER") === "100" && /^1\d\d$/.test(headers.get("VERSION") ?? "100") &&
    (headers.get("DATA") ?? "OFXSGML") === "OFXSGML" && (headers.get("COMPRESSION") ?? "NONE") === "NONE",
    "OFX header", "Unsupported");
  return source.slice(end);
}

export function parseXml(input: string, ofx = false): Element {
  check(typeof input === "string", "input");
  check(input.length <= maxBytes && byteLength(input) <= maxBytes, "input", "LimitExceeded");
  check(!invalidXml.test(input), "character", "InvalidXml");
  let source = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const sgml = ofx && source.trimStart().startsWith("OFXHEADER:");
  if (sgml) source = sgmlHeader(source);
  let at = 0;
  let nodes = 0;
  let root: Element | undefined;
  let namespace = "";
  let ofxHeader = false;
  const stack: Frame[] = [];
  const base: Record<string, string> = Object.create(null);
  base.xml = xmlNamespace;
  base[""] = "";
  function take(pattern: RegExp) {
    pattern.lastIndex = at;
    const found = pattern.exec(source)?.[0];
    if (found) at = pattern.lastIndex;
    return found;
  }
  function consume(token: string) {
    if (!source.startsWith(token, at)) return false;
    at += token.length;
    return true;
  }
  function until(end: string) {
    const stop = source.indexOf(end, at);
    check(stop >= 0, "unterminated markup", "InvalidXml");
    const value = source.slice(at, stop);
    at = stop + end.length;
    return value;
  }
  function append(value: string) {
    const parent = stack.at(-1)?.element;
    if (!parent) {
      check(!/[^ \t\n]/.test(value), "outside root", "InvalidXml");
      return;
    }
    if (parent.children.length) {
      check(!value.trim(), "mixed content", "InvalidXml");
      return;
    }
    check(parent.text.length + value.length <= 16384, "text", "LimitExceeded");
    parent.text += value;
  }
  function close() {
    const { element } = stack.pop()!;
    element.text = element.text.trim();
    check(!element.children.length || !element.text, "mixed content", "InvalidXml");
  }
  while (at < source.length) {
    if (!consume("<")) {
      const next = source.indexOf("<", at);
      const raw = source.slice(at, next < 0 ? source.length : next);
      check(!raw.includes("]]>") && (stack.length || !raw.includes("&")), "text", "InvalidXml");
      check(raw.length <= 65536, "text", "LimitExceeded");
      append(decode(raw, sgml));
      at += raw.length;
      continue;
    }
    if (consume("!--")) {
      const body = until("-->");
      check(!body.includes("--") && !body.endsWith("-"), "comment", "InvalidXml");
      continue;
    }
    if (consume("![CDATA[")) {
      check(stack.length, "CDATA", "InvalidXml");
      append(until("]]>"));
      continue;
    }
    if (consume("!")) throw new StatementError("InvalidXml", "declaration");
    const initial = at === 1;
    const closing = consume("/");
    const instruction = !closing && consume("?");
    const tag = take(qualified);
    check(tag, "tag", "InvalidXml");
    const top = stack.at(-1);
    if (sgml && top && !(closing && top.tag === tag) && !top.element.children.length &&
        (top.element.text.trim() || /^(?:NAME|MEMO|CHECKNUM|REFNUM|MESSAGE|TRNUID|CLTCOOKIE)$/.test(top.tag))) close();
    if (closing) {
      take(whitespace);
      check(stack.at(-1)?.tag === tag && consume(">"), "closing tag", "InvalidXml");
      close();
      continue;
    }
    const attrs = new Map<string, string>();
    while (take(whitespace)) {
      const key = take(qualified);
      if (!key) break;
      check(attrs.size < 16, "attributes", "LimitExceeded");
      take(whitespace);
      check(!attrs.has(key) && consume("="), "attribute", "InvalidXml");
      take(whitespace);
      const quote = source[at++];
      check(quote === "'" || quote === '"', "attribute", "InvalidXml");
      const value = until(quote);
      check(value.length <= 4096, "attribute", "LimitExceeded");
      check(!value.includes("<") && !(instruction && (value.includes("&") || value.includes("?>"))), "attribute", "InvalidXml");
      attrs.set(key, decode(value.replace(/[\t\n]/g, " "), false));
    }
    if (instruction) {
      check(!root && !sgml && consume("?>"), "processing instruction", "InvalidXml");
      if (tag === "xml") {
        check(initial && /^version(?: encoding)?(?: standalone)?$/.test([...attrs.keys()].join(" ")) &&
          attrs.get("version") === "1.0" && /^[A-Za-z][A-Za-z0-9._-]*$/.test(attrs.get("encoding") ?? "UTF-8") &&
          /^(?:yes|no)$/.test(attrs.get("standalone") ?? "no"), "XML declaration", "InvalidXml");
      } else {
        check(ofx && !ofxHeader && tag === "OFX" && attrs.get("OFXHEADER") === "200" &&
          /^2\d\d$/.test(attrs.get("VERSION") ?? ""), "OFX instruction", "Unsupported");
        ofxHeader = true;
      }
      continue;
    }
    const empty = consume("/");
    check(consume(">"), "start tag", "InvalidXml");
    check(++nodes <= maxElements && stack.length < 32, "elements", "LimitExceeded");
    const parent = stack.at(-1);
    check(parent || !root, "multiple roots", "InvalidXml");
    const inherited = parent?.scope ?? base;
    let scope = inherited;
    for (const [key, value] of attrs) {
      if (key !== "xmlns" && !key.startsWith("xmlns:")) continue;
      const prefix = key.slice(6);
      check(prefix !== "xmlns" && (!prefix || value) && (prefix === "xml") === (value === xmlNamespace) &&
        value !== "http://www.w3.org/2000/xmlns/", "namespace", "InvalidXml");
      if (scope === inherited) scope = Object.create(inherited);
      scope[prefix] = value;
    }
    const names = new Set<string>();
    for (const key of attrs.keys()) {
      if (!key.includes(":") || key.startsWith("xmlns:")) continue;
      const [prefix, local] = key.split(":");
      const uri = scope[prefix!];
      const name = `${uri}\0${local}`;
      check(uri && !names.has(name), "attribute namespace", "InvalidXml");
      names.add(name);
    }
    const colon = tag.indexOf(":");
    const uri = scope[colon < 0 ? "" : tag.slice(0, colon)];
    const name = tag.slice(colon + 1);
    check(uri !== undefined, "namespace", "InvalidXml");
    if (!root) namespace = uri;
    check(ofx ? !uri || uri === ofxNamespace : uri === namespace &&
      (!uri || /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.0[2-8]$/.test(uri)), "namespace", "Unsupported");
    const element: Element = { name, text: "", children: [] };
    if (attrs.has("Ccy")) element.currency = attrs.get("Ccy")!;
    if (parent) parent.element.children.push(element);
    else root = element;
    if (!empty) stack.push({ element, tag, scope });
  }
  check(root && !stack.length, "incomplete document", "InvalidXml");
  return root;
}

export function children(parent: Element | undefined, name: string): Element[] {
  return parent?.children.filter(child => child.name === name) ?? [];
}

export function placements(root: Element, expected: Record<string, number>): void {
  function visit(element: Element) {
    if (Object.hasOwn(expected, element.name)) expected[element.name] = expected[element.name]! - 1;
    for (const entry of element.children) visit(entry);
  }
  visit(root);
  for (const [name, count] of Object.entries(expected)) check(count === 0, name, "Unsupported");
}

export function child(parent: Element | undefined, name: string): Element | undefined {
  const matches = children(parent, name);
  check(matches.length <= 1, name);
  return matches[0];
}

export function required(parent: Element | undefined, name: string): Element {
  const result = child(parent, name);
  check(result, name);
  return result;
}

export function leaf(element: Element): string {
  check(!element.children.length, element.name);
  return field(element.text, element.name);
}

export function text(parent: Element | undefined, name: string): string {
  return leaf(required(parent, name));
}

export function optional(parent: Element | undefined, name: string): string | undefined {
  const element = child(parent, name);
  if (element) return leaf(element);
  return undefined;
}

export function trackFields() {
  const used = new Set<Element>();
  const mark = <T extends Element | undefined>(element: T): T => {
    if (element) used.add(element);
    return element;
  };
  const find = (parent: Element | undefined, name: string) => mark(child(parent, name));
  const need = (parent: Element | undefined, name: string) => mark(required(parent, name));
  function report(parent: Element, location: string, losses: StatementLoss[]): void {
    for (const element of parent.children) {
      if (!used.has(element)) losses.push({ location, field: element.name });
      else if (element.children.length) report(element, `${location}/${element.name}`, losses);
    }
  }
  return {
    child: find,
    required: need,
    leaf: (element: Element) => leaf(mark(element)),
    text: (parent: Element | undefined, name: string) => leaf(need(parent, name)),
    optional: (parent: Element | undefined, name: string) => {
      const element = find(parent, name);
      return element && leaf(element);
    },
    report,
  };
}

export function tag(name: string, value: string, max?: number): string {
  const escaped = field(value, name, max).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;");
  return `<${name}>${escaped}</${name}>`;
}

export function emit<T>(header: string, items: readonly T[], row: (item: T, index: number) => string, footer: string): string {
  const count = (chunk: string) => chunk.match(/<[A-Za-z]/g)?.length ?? 0;
  let size = byteLength(header) + byteLength(footer);
  let nodes = count(header) + count(footer);
  const chunks = [header];
  for (let i = 0; i < items.length; i++) {
    const chunk = row(items[i]!, i);
    size += byteLength(chunk);
    nodes += count(chunk);
    check(size <= maxBytes && nodes <= maxElements, "output", "LimitExceeded");
    chunks.push(chunk);
  }
  return chunks.join("") + footer;
}
