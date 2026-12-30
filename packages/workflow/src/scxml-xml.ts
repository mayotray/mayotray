import { bytes, check } from "./interchange.js";

export const namespace = "http://www.w3.org/2005/07/scxml";
const maxBytes = 8 * 1024 * 1024;
export const validText = (text: string) => !/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text);
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' };
const escapes = new Map(Object.entries(entities).map(([key, char]) => [char, `&${key};`]));

export function bounded(text: string) {
  check(text.length <= maxBytes && bytes(text) <= maxBytes, "LimitExceeded", "/", "Expected at most 8 MiB of UTF-8");
  return text;
}

export function escape(text: string) {
  check(validText(text), "InvalidXml", "/", "Invalid XML character");
  return text.replace(/[&<>"'\r\n\t]/g, char => escapes.get(char) ?? `&#${char.charCodeAt(0)};`);
}

function syntax(ok: unknown, detail: string): asserts ok {
  check(ok, "InvalidXml", "/", detail);
}

function decode(raw: string) {
  if (!raw.includes("&")) return raw;
  const reference = /&([a-z]+|#\d+|#x[\da-fA-F]+);/y;
  let result = "", start = 0;
  for (let i = raw.indexOf("&"); i !== -1; i = raw.indexOf("&", start)) {
    reference.lastIndex = i;
    const name = reference.exec(raw)?.[1];
    syntax(name, "Malformed character reference");
    result += raw.slice(start, i);
    if (Object.hasOwn(entities, name)) result += entities[name];
    else {
      check(name.startsWith("#"), "UnsafeXml", "/", "Custom entities are not supported");
      const point = name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      syntax(point === 9 || point === 10 || point === 13 || (point >= 0x20 && point <= 0xd7ff) ||
        (point >= 0xe000 && point <= 0xfffd) || (point >= 0x10000 && point <= 0x10ffff), "Invalid XML scalar");
      result += String.fromCodePoint(point);
    }
    start = reference.lastIndex;
  }
  return result + raw.slice(start);
}

export type Element = {
  name: string;
  attrs: Record<string, string | undefined>;
  children: Element[];
  hasText: boolean;
};

export function parseXml(input: string): Element {
  syntax(typeof input === "string", "Expected XML text");
  check(input.length <= maxBytes, "LimitExceeded", "/", "XML exceeds 8 MiB");
  check(!/<!DOCTYPE|<!ENTITY/i.test(input), "UnsafeXml", "/", "DTD and entity declarations are forbidden");
  syntax(validText(bounded(input)), "Invalid XML character");
  const text = input.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  let at = 0, count = 0;
  if (text.startsWith("<?xml")) {
    const end = text.indexOf("?>");
    syntax(end >= 0 && end < 256, "Invalid declaration");
    const declaration = text.slice(0, end).replace(/[\t\n]/g, " ");
    syntax(/^<\?xml +version *= *(['"])1\.0\1(?: +encoding *= *(['"])[uU][tT][fF]-8\2)?(?: +standalone *= *(['"])(?:yes|no)\3)? *$/.test(declaration),
      "Expected XML 1.0, UTF-8");
    at = end + 2;
  }
  const qname = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
  function name() {
    qname.lastIndex = at;
    const token = qname.exec(text)?.[0];
    syntax(token, "Expected XML name");
    check(token.length <= 128, "LimitExceeded", "/", "XML name too long");
    at = qname.lastIndex;
    return token;
  }
  function space() {
    const before = at;
    while (text[at] === " " || text[at] === "\n" || text[at] === "\t") at++;
    return at > before;
  }
  function comment() {
    const end = text.indexOf("--", at + 4);
    syntax(end >= 0 && text[end + 2] === ">", "Malformed comment");
    at = end + 3;
  }
  function misc() {
    space();
    while (text.startsWith("<!--", at)) {
      comment();
      space();
    }
  }
  function element(depth: number, inherited: ReadonlySet<string>): Element {
    check(depth <= 32 && ++count <= 16384, "LimitExceeded", "/", "XML depth or element count");
    syntax(text[at++] === "<", "Expected start tag");
    const tag = name();
    const attrs: Element["attrs"] = Object.create(null);
    const bindings = new Set<string>();
    let attributes = 0;
    while (space() && text[at] !== "/" && text[at] !== ">") {
      check(++attributes <= 32, "LimitExceeded", "/", "Too many attributes");
      const key = name();
      space();
      syntax(text[at++] === "=", "Expected attribute value");
      space();
      const quote = text[at++];
      syntax(quote === '"' || quote === "'", "Unquoted attribute");
      const end = text.indexOf(quote, at);
      syntax(end >= 0, "Unclosed attribute");
      const raw = text.slice(at, end);
      syntax(!raw.includes("<"), "Invalid attribute");
      const value = decode(raw.replace(/[\t\n]/g, " "));
      if (key === "xmlns" || key.startsWith("xmlns:")) {
        const prefix = key.slice(6);
        syntax(!bindings.has(prefix) && prefix !== "xml" && prefix !== "xmlns", "Invalid namespace declaration");
        check(value === namespace, "Unsupported", "/", "Expected the SCXML namespace");
        bindings.add(prefix);
      } else {
        syntax(!Object.hasOwn(attrs, key), "Duplicate attribute");
        check(!key.includes(":"), "Unsupported", "/", "Qualified attribute");
        attrs[key] = value;
      }
      at = end + 1;
    }
    const prefixes = bindings.size ? new Set([...inherited, ...bindings]) : inherited;
    const split = tag.indexOf(":");
    syntax(prefixes.has(split < 0 ? "" : tag.slice(0, split)), "Missing SCXML namespace binding");
    const node: Element = { name: tag.slice(split + 1), attrs, children: [], hasText: false };
    const empty = text[at] === "/";
    if (empty) at++;
    syntax(text[at++] === ">", "Malformed start tag");
    if (empty) return node;
    while (!text.startsWith("</", at)) {
      if (text.startsWith("<!--", at)) comment();
      else if (text.startsWith("<![CDATA[", at)) {
        const end = text.indexOf("]]>", at + 9);
        syntax(end >= 0, "Unclosed CDATA");
        if (/[^\t\n\r ]/.test(text.slice(at + 9, end))) node.hasText = true;
        at = end + 3;
      } else if (text[at] === "<") node.children.push(element(depth + 1, prefixes));
      else {
        const end = text.indexOf("<", at);
        syntax(end >= 0, "Unclosed element");
        const raw = text.slice(at, end);
        syntax(!raw.includes("]]>"), "Invalid character data");
        if (/[^\t\n\r ]/.test(decode(raw))) node.hasText = true;
        at = end;
      }
    }
    at += 2;
    syntax(name() === tag, "Mismatched end tag");
    space();
    syntax(text[at++] === ">", "Malformed end tag");
    return node;
  }
  misc();
  const root = element(1, new Set());
  misc();
  syntax(at === text.length, "Trailing data");
  return root;
}
