import { HostError } from "@mayotray/host";

export type PlanInterchangeErrorCode = "InvalidXml" | "UnsafeXml" | "InvalidProject" | "InvalidOptions"
  | "Inexact" | "LimitExceeded" | "LossyConversion";

export class PlanInterchangeError extends HostError {
  declare readonly code: PlanInterchangeErrorCode;

  constructor(code: PlanInterchangeErrorCode, readonly location: string, readonly detail: string) {
    super(code, { location, detail });
    this.name = "PlanInterchangeError";
    this.message = `${code} at ${location}: ${detail}`;
  }
}

export function check(value: unknown, location: string, detail: string,
  code: PlanInterchangeErrorCode = "InvalidProject"): asserts value {
  if (!value) throw new PlanInterchangeError(code, location, detail);
}

export const namespace = "http://schemas.microsoft.com/project";
const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
const invalid = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const encoder = new TextEncoder();
const maxBytes = 8 * 1024 * 1024;
const maxText = 65536;

export function limit(ok: boolean, location: string) {
  check(ok, location, "interchange limit exceeded", "LimitExceeded");
}

export function text(value: string, location: string, max = maxText) {
  check(typeof value === "string", location, "expected text");
  limit(value.length <= max || value.length <= max * 2 && [...value].length <= max, location);
  check(!invalid.test(value), location, "invalid XML character", "InvalidXml");
  return value;
}

export function tag(name: string, value: string | number | undefined) {
  if (value === undefined) return "";
  const escaped = text(String(value), name).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;");
  return `<${name}>${escaped}</${name}>`;
}

export function writer() {
  let bytes = 0;
  const parts: string[] = [];
  return {
    push(part: string) {
      bytes += encoder.encode(part).length;
      limit(bytes <= maxBytes, "output");
      parts.push(part);
    },
    xml: () => parts.join(""),
  };
}

function syntax(ok: unknown, detail: string): asserts ok {
  check(ok, "XML", detail, "InvalidXml");
}

const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
const reference = /&(#x[\da-fA-F]{1,8}|#\d{1,10}|[A-Za-z]{1,16});/y;

function decode(raw: string) {
  let result = "";
  let start = 0;
  for (let at = raw.indexOf("&"); at >= 0; at = raw.indexOf("&", start)) {
    result += raw.slice(start, at);
    reference.lastIndex = at;
    const ref = reference.exec(raw)?.[1];
    syntax(ref, "malformed entity reference");
    start = reference.lastIndex;
    if (!ref.startsWith("#")) {
      const value = entities.get(ref);
      check(value, "XML", "custom entity reference", "UnsafeXml");
      result += value;
    } else {
      const point = ref.startsWith("#x") ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      const valid = point === 9 || point === 10 || point === 13 || point >= 0x20 && point <= 0xd7ff ||
        point >= 0xe000 && point <= 0xfffd || point >= 0x10000;
      syntax(valid && point <= 0x10ffff, "invalid XML character reference");
      result += String.fromCodePoint(point);
    }
    limit(result.length <= 2 * maxText, "element text");
  }
  return result + raw.slice(start);
}

export type Element = { name: string; children: Element[]; text: string };
type Frame = { tag: string; element: Element; scope: Record<string, string> };

export function parseXml(input: string): Element {
  syntax(typeof input === "string", "expected text");
  limit(input.length <= maxBytes, "input");
  check(!/<!DOCTYPE|<!ENTITY/i.test(input), "XML", "DTD and entity declarations are forbidden", "UnsafeXml");
  limit(encoder.encode(input).length <= maxBytes, "input");
  syntax(!invalid.test(input), "invalid character");
  const source = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const stack: Frame[] = [];
  const base: Record<string, string> = Object.create(null);
  base.xml = xmlNamespace;
  let root: Element | undefined;
  let nodes = 0;
  let at = 0;
  const qualified = /[A-Za-z_][\w.-]{0,63}(?::[A-Za-z_][\w.-]{0,63})?/y;
  const whitespace = /[ \t\n]+/y;
  function take(pattern: RegExp) {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (match) at = pattern.lastIndex;
    return match?.[0];
  }
  function consume(token: string) {
    if (!source.startsWith(token, at)) return false;
    at += token.length;
    return true;
  }
  function until(token: string) {
    const end = source.indexOf(token, at);
    syntax(end >= 0, "unterminated markup");
    const value = source.slice(at, end);
    at = end + token.length;
    return value;
  }
  function append(value: string) {
    const parent = stack.at(-1)?.element;
    syntax(parent, "text outside document");
    limit(parent.text.length + value.length <= 2 * maxText, "element text");
    parent.text += value;
  }
  if (consume("<?xml")) {
    const declaration = until("?>").replace(/[\t\n]/g, " ");
    syntax(declaration.length <= 256 &&
      /^ +version *= *(['"])1\.0\1(?: +encoding *= *(['"])[Uu][Tt][Ff]-8\2)?(?: +standalone *= *(['"])(?:yes|no)\3)? *$/.test(declaration),
    "invalid XML declaration");
  }
  while (at < source.length) {
    if (!stack.length && take(whitespace)) continue;
    if (consume("<!--")) {
      until("--");
      syntax(consume(">"), "invalid comment");
    } else if (consume("<![CDATA[")) {
      append(until("]]>"));
    } else if (consume("</")) {
      const closing = take(qualified);
      take(whitespace);
      syntax(closing && stack.pop()?.tag === closing && consume(">"), "mismatched end tag");
    } else if (consume("<")) {
      limit(stack.length < 32 && ++nodes <= 131072, "depth or elements");
      const qname = take(qualified);
      syntax(qname, "invalid start tag");
      const parent = stack.at(-1);
      syntax(parent || !root, "multiple roots");
      const inherited = parent?.scope ?? base;
      let scope = inherited;
      let attrs = 0;
      while (take(whitespace) && source[at] !== "/" && source[at] !== ">") {
        limit(++attrs <= 16, "attributes");
        const key = take(qualified);
        syntax(key && (key === "xmlns" || key.startsWith("xmlns:")), "unexpected attribute");
        take(whitespace);
        syntax(consume("="), "missing attribute value");
        take(whitespace);
        const quote = source[at++];
        syntax(quote === "'" || quote === '"', "unquoted attribute");
        const raw = until(quote);
        limit(raw.length <= 1024, "namespace");
        syntax(!raw.includes("<"), "invalid attribute");
        const uri = decode(raw);
        const prefix = key.slice(6);
        if (scope === inherited) scope = Object.create(inherited);
        syntax(!Object.hasOwn(scope, prefix) && prefix !== "xmlns" && (!prefix || uri) &&
          !/[ \t\r\n]/.test(uri) && (prefix === "xml") === (uri === xmlNamespace) &&
          uri !== "http://www.w3.org/2000/xmlns/", "invalid namespace declaration");
        scope[prefix] = uri;
      }
      const empty = consume("/");
      syntax(consume(">"), "invalid start tag");
      const colon = qname.indexOf(":");
      syntax(scope[colon < 0 ? "" : qname.slice(0, colon)] === namespace, "expected MSPDI namespace");
      const element: Element = { name: qname.slice(colon + 1), text: "", children: [] };
      if (parent) parent.element.children.push(element);
      else root = element;
      if (!empty) stack.push({ element, tag: qname, scope });
    } else {
      const end = source.indexOf("<", at);
      syntax(stack.length && end >= 0, "unexpected text");
      const raw = source.slice(at, end);
      limit(raw.length <= 12 * maxText, "element text");
      syntax(!raw.includes("]]>"), "invalid text");
      append(decode(raw));
      at = end;
    }
  }
  syntax(root && !stack.length, "incomplete document");
  return root;
}
