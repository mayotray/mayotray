import { HostError } from "@mayotray/host";

export type UblErrorCode = "InvalidXml" | "UnsafeXml" | "InvalidDocument" | "Unsupported" | "LimitExceeded"
  | "InvalidDecimal" | "Inexact" | "Overflow" | "Mismatch" | "InvalidOptions";

export class UblError extends HostError {
  declare readonly code: UblErrorCode;

  constructor(code: UblErrorCode, readonly field: string) {
    super(code, { field });
    this.name = "UblError";
    this.message = `${code}: ${field}`;
  }
}

export function check(ok: unknown, field: string, code: UblErrorCode = "InvalidDocument"): asserts ok {
  if (!ok) throw new UblError(code, field);
}

const base = "urn:oasis:names:specification:ubl:schema:xsd:";
const namespaces = {
  cac: `${base}CommonAggregateComponents-2`,
  cbc: `${base}CommonBasicComponents-2`,
  ext: `${base}CommonExtensionComponents-2`,
  mt: "urn:mayotray:commitments:1",
};
const xmlUri = "http://www.w3.org/XML/1998/namespace";
const encoder = new TextEncoder();
const invalid = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const maxBytes = 2 * 1024 * 1024;
const limit = (s: string, max: number) => check(s.length <= max && encoder.encode(s).length <= max, "bytes", "LimitExceeded");

export function text(value: unknown, field: string) {
  check(typeof value === "string", field);
  limit(value, 1024);
  check(value.trim() && !invalid.test(value), field);
  return value;
}

export function escape(value: string) {
  return text(value, "text").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;").replaceAll("\t", "&#9;");
}

export function envelope(kind: string, body: string, extensions: boolean) {
  const declarations = Object.entries(namespaces).filter(([key]) => extensions || key === "cac" || key === "cbc")
    .map(([key, uri]) => ` xmlns:${key}="${uri}"`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<${kind} xmlns="${base}${kind}-2"${declarations}>${body}</${kind}>`;
  limit(xml, maxBytes);
  return xml;
}

function syntax(ok: unknown, field: string): asserts ok {
  check(ok, field, "InvalidXml");
}

function decode(raw: string) {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return raw.replace(/&(?:([a-z]+|#\d{1,10}|#x[\da-fA-F]{1,8});)?/g, (_, entity?: string) => {
    syntax(entity, "reference");
    if (Object.hasOwn(entities, entity)) return entities[entity]!;
    syntax(entity.startsWith("#"), "unknown entity");
    const n = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    syntax(n <= 0x10ffff && !invalid.test(String.fromCodePoint(n)), "character reference");
    return String.fromCodePoint(n);
  });
}

export class Element {
  readonly children: Element[] = [];
  data = "";
  private offset = 0;

  constructor(readonly name: string, private readonly attributes: Map<string, string>) {}

  maybe(name: string) {
    const child = this.children[this.offset];
    if (child?.name !== name) return undefined;
    this.offset++;
    return child;
  }

  take(name: string) {
    const child = this.maybe(name);
    check(child, `${this.name}/${name}`);
    return child;
  }

  many(name: string) {
    const result: Element[] = [];
    while (this.children[this.offset]?.name === name) result.push(this.children[this.offset++]!);
    check(result.length <= 1024, name, "LimitExceeded");
    return result;
  }

  attr(name: string) {
    const value = this.attributes.get(name);
    this.attributes.delete(name);
    return value;
  }

  value() {
    check(!this.children.length && !this.attributes.size, this.name, "Unsupported");
    return text(this.data, this.name);
  }

  done() {
    check(!this.attributes.size && this.offset === this.children.length,
      `${this.name}/${this.children[this.offset]?.name ?? "attribute"}`, "Unsupported");
    check(!/[^\t\n\r ]/.test(this.data), this.name);
  }
}

type Scope = { tag: string; node: Element; bindings: Map<string, string> };

export function parseXml(input: string) {
  syntax(typeof input === "string", "input");
  limit(input, maxBytes);
  syntax(!invalid.test(input), "character");
  check(!/<!DOCTYPE|<!ENTITY/i.test(input), "DTD", "UnsafeXml");
  const source = input.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const stack: Scope[] = [];
  let root: Element | undefined;
  let count = 0;
  let at = 0;
  if (source.startsWith("<?xml")) {
    const end = source.indexOf("?>");
    syntax(end > 0 && end < 256, "declaration");
    const declaration = source.slice(0, end).replace(/[\t\n]/g, " ");
    syntax(/^<\?xml +version *= *(['"])1\.0\1(?: +encoding *= *(['"])[uU][tT][fF]-8\2)?(?: +standalone *= *(['"])(?:yes|no)\3)? *$/.test(declaration), "declaration");
    at = end + 2;
  }
  const qname = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
  function name() {
    qname.lastIndex = at;
    const match = qname.exec(source);
    syntax(match, "name");
    check(match[0].length <= 128, "name", "LimitExceeded");
    at = qname.lastIndex;
    return match[0];
  }
  function space() {
    const start = at;
    while (source[at] === " " || source[at] === "\t" || source[at] === "\n") at++;
    return at !== start;
  }
  function append(data: string) {
    const node = stack.at(-1)?.node;
    syntax(node, "outside root");
    check(node.data.length + data.length <= 8192, "element text", "LimitExceeded");
    node.data += data;
  }
  function open() {
    check(++count <= 32768 && stack.length < 32, "elements or depth", "LimitExceeded");
    const tag = name();
    const bindings = new Map<string, string>();
    const attributes = new Map<string, string>();
    while (space() && source[at] !== ">" && source[at] !== "/") {
      check(bindings.size + attributes.size < 32, "attributes", "LimitExceeded");
      const key = name();
      space();
      syntax(source[at++] === "=", "attribute");
      space();
      const quote = source[at++];
      syntax(quote === '"' || quote === "'", "quote");
      const end = source.indexOf(quote, at);
      syntax(end >= 0, "attribute");
      const raw = source.slice(at, end);
      syntax(!raw.includes("<"), "attribute");
      const value = decode(raw.replace(/[\t\n]/g, " "));
      limit(value, 1024);
      at = end + 1;
      if (key === "xmlns" || key.startsWith("xmlns:")) {
        const prefix = key.slice(6);
        syntax(!bindings.has(prefix) && prefix !== "xmlns" && (!prefix || value) && !/[\t\n\r ]/.test(value) &&
          (prefix === "xml") === (value === xmlUri) && value !== "http://www.w3.org/2000/xmlns/", "namespace");
        bindings.set(prefix, value);
      } else {
        syntax(!attributes.has(key), "duplicate attribute");
        check(!key.includes(":"), "qualified attribute", "Unsupported");
        attributes.set(key, value);
      }
    }
    const empty = source[at] === "/";
    if (empty) at++;
    syntax(source[at++] === ">", "start tag");
    const split = tag.indexOf(":");
    const prefix = split === -1 ? "" : tag.slice(0, split);
    const local = tag.slice(split + 1);
    let uri = bindings.get(prefix);
    for (let i = stack.length - 1; uri === undefined && i >= 0; i--) uri = stack[i]!.bindings.get(prefix);
    syntax(!prefix || uri, "unbound prefix");
    const parent = stack.at(-1)?.node;
    let node: Element;
    if (!parent) {
      syntax(!root, "multiple roots");
      check(["Order", "ReceiptAdvice", "Invoice", "CreditNote"].includes(local) && uri === `${base}${local}-2`, "root", "Unsupported");
      root = node = new Element(local, attributes);
    } else {
      const ns = Object.entries(namespaces).find(([, namespace]) => uri === namespace);
      check(ns, "namespace", "Unsupported");
      node = new Element(`${ns[0]}:${local}`, attributes);
      parent.children.push(node);
    }
    if (!empty) stack.push({ tag, node, bindings });
  }
  while (at < source.length) {
    if (source[at] !== "<") {
      if (!stack.length) {
        syntax(space(), "outside root");
        continue;
      }
      const end = source.indexOf("<", at);
      syntax(end >= 0, "unclosed element");
      const raw = source.slice(at, end);
      syntax(!raw.includes("]]>"), "text");
      append(decode(raw));
      at = end;
    } else if (source.startsWith("<!--", at)) {
      const end = source.indexOf("--", at + 4);
      syntax(end >= 0 && source[end + 2] === ">", "comment");
      at = end + 3;
    } else if (source.startsWith("<![CDATA[", at)) {
      const end = source.indexOf("]]>", at + 9);
      syntax(end >= 0, "CDATA");
      append(source.slice(at + 9, end));
      at = end + 3;
    } else if (source.startsWith("</", at)) {
      at += 2;
      syntax(name() === stack.pop()?.tag, "end tag");
      space();
      syntax(source[at++] === ">", "end tag");
    } else {
      at++;
      open();
    }
  }
  syntax(root && !stack.length, "incomplete document");
  return root;
}
