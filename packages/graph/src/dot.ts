import {
  dictionary, exactInteger, exportGraph, finishGraph, GraphInterchangeError, identifier, inputText, limit, maxEdges,
  maxNodes, requireGraph, scalarEntries, scalarProperties, syntax, unsupported, weight,
} from "./interchange.js";
import type { GraphInterchange, GraphInterchangeInput } from "./interchange.js";
import { parseInterchangeJson } from "./interchange-json.js";
import type { Edge, Property } from "./types.js";

export { GraphInterchangeError };
export type { GraphInterchange, GraphInterchangeErrorCode, GraphInterchangeInput } from "./interchange.js";

const aliasPrefix = "_mayotray_";
const names = new Set(["node", "edge", "graph", "digraph", "subgraph", "strict"]);
const attrLimit = 40;
const literalLimit = 1024 * 1024;

const quote = (text: string) => `"${text.replaceAll('"', '\\"')}"`;
const alias = (text: string) => text.includes("\\") || text.startsWith(aliasPrefix) ? aliasPrefix + encodeURIComponent(text) : text;
const escaped = (text: string) => text.replaceAll("\\", "\\\\");

function identityAttr(key: "id" | "kind", value: string): string {
  const id = alias(value);
  return `${key}=${quote(id)}${id === value ? "" : `, mayotray_${key}=${quote(encodeURIComponent(value))}`}`;
}

function propertyAttrs(properties: readonly Property[]): string {
  if (properties.length === 0) return "";
  const label = properties.find(p => p.key === "label")?.value;
  const display = label?.kind === "text"
    ? `, label=${quote(escaped(label.value).replace(/\r\n|\r|\n/g, "\\n").replace(/[\u0000-\u001f\u007f]/g, "�"))}`
    : "";
  const payload = JSON.stringify(Object.fromEntries(scalarEntries(properties)));
  return `${display}, mayotray_properties=${quote(escaped(payload))}`;
}

export function exportDot(input: GraphInterchangeInput): string {
  const { directed, nodes, edges } = exportGraph(input);
  const lines = [directed ? "digraph {" : "graph {"];
  for (const { id, kind, properties } of nodes) {
    const nodeId = alias(id);
    const restore = nodeId === id ? "" : `, mayotray_id=${quote(encodeURIComponent(id))}`;
    lines.push(`  ${quote(nodeId)} [${identityAttr("kind", kind)}${restore}${propertyAttrs(properties)}];`);
  }
  for (const { id, from, to, kind, weight, properties } of edges) {
    const edgeWeight = weight === null ? "" : `, weight=${weight}`;
    lines.push(`  ${quote(alias(from))} ${directed ? "->" : "--"} ${quote(alias(to))} ` +
      `[${identityAttr("id", id)}, ${identityAttr("kind", kind)}${edgeWeight}${propertyAttrs(properties)}];`);
  }
  const result = lines.join("\n") + "\n}\n";
  inputText(result);
  return result;
}

type Attrs = Map<string, string>;
type Token = { kind: "word" | "quoted" | "punct" | "end"; text: string; offset: number };

function dotLexer(text: string) {
  const word = /[A-Za-z_\u0080-\uffff][A-Za-z_0-9\u0080-\uffff]*/y;
  const numeral = /-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)/y;
  let i = text[0] === "\ufeff" ? 1 : 0, tokens = 0;
  function quoted(start: number): Token {
    const pieces: string[] = [];
    let chunk = ++i;
    while (i < text.length) {
      limit(i - start <= literalLimit, "DOT string token");
      const c = text[i++];
      if (c === '"') {
        pieces.push(text.slice(chunk, i - 1));
        return { kind: "quoted", text: pieces.join(""), offset: start };
      }
      if (c !== "\\") continue;
      const next = text[i];
      if (next === "\\") { i++; continue; }
      if (next !== '"' && next !== "\n" && next !== "\r") continue;
      pieces.push(text.slice(chunk, i - 1));
      if (next === '"') pieces.push('"');
      i += next === "\r" && text[i + 1] === "\n" ? 2 : 1;
      chunk = i;
    }
    return syntax("Unclosed DOT string", start);
  }
  return (): Token => {
    for (;;) {
      if (i >= text.length) return { kind: "end", text: "", offset: i };
      const c = text[i];
      if (c === " " || c === "\r" || c === "\n" || c === "\t") i++;
      else if (c === "#" || text.startsWith("//", i)) {
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      } else if (text.startsWith("/*", i)) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) syntax("Unclosed DOT block comment", i);
        i = end + 2;
      } else break;
    }
    limit(++tokens <= 262144, "DOT token count");
    const offset = i, c = text[i]!;
    if (c === '"') return quoted(offset);
    if (text.startsWith("->", i) || text.startsWith("--", i)) {
      i += 2;
      return { kind: "punct", text: text.slice(offset, i), offset };
    }
    if ("{}[];,=+".includes(c)) {
      i++;
      return { kind: "punct", text: c, offset };
    }
    if (c === "<" || c === ":") unsupported("DOT HTML strings and ports are not supported", offset);
    word.lastIndex = numeral.lastIndex = i;
    const name = word.exec(text);
    if (name) {
      i = word.lastIndex;
      return { kind: "word", text: name[0], offset };
    }
    const number = numeral.exec(text);
    if (number) {
      i = numeral.lastIndex;
      if (i < text.length && /[.A-Za-z_\u0080-\uffff]/.test(text[i]!)) syntax("Invalid DOT numeral delimiter", i);
      return { kind: "word", text: number[0], offset };
    }
    return syntax("Unexpected DOT character", offset);
  };
}

function original(physical: string, attrs: Attrs, key: "id" | "kind"): string {
  const stored = attrs.get(`mayotray_${key}`);
  if (stored === undefined) return physical;
  let value;
  try { value = decodeURIComponent(stored); } catch { throw new GraphInterchangeError("InvalidGraph", "Invalid DOT identity encoding"); }
  requireGraph(physical !== value && physical === alias(value), "DOT identity does not match its alias");
  return value;
}

function decodeLabel(value: string, labels: Map<string, string>): string {
  const cached = labels.get(value);
  if (cached !== undefined) return cached;
  const decoded = value.replace(/\\(.)/gsu, (_, escape: string) => {
    if ("NGLETH".includes(escape)) unsupported("DOT label substitutions are not supported");
    return "nlr".includes(escape) ? "\n" : escape;
  });
  labels.set(value, decoded);
  return decoded;
}

function properties(attrs: Attrs, edge: boolean, labels: Map<string, string>): Property[] {
  const payload = attrs.get("mayotray_properties");
  let entries: [string, unknown][] = [];
  if (payload !== undefined) {
    try {
      entries = Object.entries(dictionary(parseInterchangeJson(payload.replaceAll("\\\\", "\\")), "DOT properties"));
    } catch (error) {
      if (!(error instanceof GraphInterchangeError) || error.code !== "InvalidSyntax") throw error;
      throw new GraphInterchangeError("InvalidGraph", "Malformed DOT property payload");
    }
  }
  const storedLabel = entries.some(([key]) => key === "label");
  for (const [key, value] of attrs) {
    if (key === "kind" || key === "mayotray_kind" || key === "mayotray_id" || key === "mayotray_properties" ||
      edge && (key === "id" || key === "weight") || key === "label" && storedLabel) continue;
    entries.push([key, key === "label" ? decodeLabel(value, labels) : value]);
  }
  return scalarProperties(entries);
}

export function importDot(text: string): GraphInterchange {
  inputText(text);
  if (text.includes("\0")) syntax("Unexpected NUL in DOT text", text.indexOf("\0"));
  const lex = dotLexer(text);
  let token = lex();
  const advance = () => {
    const current = token;
    token = lex();
    return current;
  };
  const fail = (message: string): never => syntax(message, token.offset);
  const punct = (value: string) => token.kind === "punct" && token.text === value;
  const keyword = (value: string) => token.kind === "word" && token.text.toLowerCase() === value;
  function take(value: string) {
    if (!punct(value)) return false;
    advance();
    return true;
  }
  function atom(): string {
    if (token.kind === "word" && !names.has(token.text.toLowerCase())) return advance().text;
    if (token.kind !== "quoted") return fail("Expected a DOT identifier");
    const values = [advance().text];
    let length = values[0]!.length;
    while (take("+")) {
      if (token.kind !== "quoted") return fail("Expected a quoted DOT string after '+'");
      const part = advance().text;
      length += part.length;
      limit(length <= literalLimit, "DOT concatenated string");
      values.push(part);
    }
    return values.join("");
  }
  function attributes(): Attrs {
    const attrs: Attrs = new Map();
    while (take("[")) {
      while (!take("]")) {
        const key = atom();
        if (!take("=")) fail("Expected '=' after DOT attribute name");
        const value = atom();
        requireGraph(!attrs.has(key), "Duplicate DOT attribute");
        attrs.set(key, value);
        limit(attrs.size <= attrLimit, "DOT attribute count");
        if (!take(",")) take(";");
      }
    }
    return attrs;
  }
  const strict = keyword("strict");
  if (strict) advance();
  const directed = keyword("digraph");
  if (!directed && !keyword("graph")) fail("Expected DOT graph or digraph");
  advance();
  if (!punct("{")) atom();
  if (!take("{")) fail("Expected '{' to open DOT graph");

  const nodeDefaults: Attrs = new Map(), edgeDefaults: Attrs = new Map();
  const nodes = new Map<string, Attrs>();
  const edges: { from: string; to: string; attrs: Attrs }[] = [];
  const pairs = new Set<string>();
  function merge(target: Attrs, source: Attrs, defaults = false) {
    for (const [key, value] of source) {
      if (defaults && key.startsWith("mayotray_")) unsupported("DOT interchange attributes cannot be defaults");
      target.set(key, value);
      limit(target.size <= attrLimit, "DOT attribute count");
    }
  }
  function node(physical: string): Attrs {
    let attrs = nodes.get(physical);
    if (!attrs) {
      limit(nodes.size < maxNodes, "Node count");
      attrs = new Map(nodeDefaults);
      nodes.set(physical, attrs);
    }
    return attrs;
  }
  const edgeOperator = directed ? "->" : "--";
  while (!take("}")) {
    if (take(";")) continue;
    if (keyword("subgraph") || punct("{")) unsupported("DOT subgraphs are not supported", token.offset);
    if (keyword("node") || keyword("edge") || keyword("graph")) {
      const group = advance().text.toLowerCase();
      if (!punct("[")) fail("Expected DOT attribute list");
      const attrs = attributes();
      if (group !== "graph") merge(group === "node" ? nodeDefaults : edgeDefaults, attrs, true);
      continue;
    }
    const first = atom();
    if (take("=")) {
      atom();
      continue;
    }
    const firstNode = node(first);
    if (punct("->") || punct("--")) {
      const start = edges.length;
      let from = first;
      do {
        if (!take(edgeOperator)) fail("DOT edge operator does not match graph direction");
        if (punct("{") || keyword("subgraph")) unsupported("DOT subgraphs are not supported", token.offset);
        const to = atom();
        node(to);
        limit(edges.length < maxEdges, "Edge count");
        if (strict) {
          const pair = JSON.stringify(!directed && from > to ? [to, from] : [from, to]);
          if (pairs.has(pair)) unsupported("Repeated edges in strict DOT graphs are not supported");
          pairs.add(pair);
        }
        edges.push({ from, to, attrs: new Map(edgeDefaults) });
        from = to;
      } while (punct("->") || punct("--"));
      const attrs = attributes();
      if (attrs.has("mayotray_properties") && edges.length - start > 1) {
        unsupported("DOT interchange properties cannot be shared across an edge chain");
      }
      for (let i = start; i < edges.length; i++) merge(edges[i]!.attrs, attrs);
    } else merge(firstNode, attributes());
  }
  if (token.kind !== "end") fail("Unexpected content after DOT graph");

  const ids = new Map<string, string>();
  const labels = new Map<string, string>();
  const nodeRecords = Array.from(nodes, ([physical, attrs]) => {
    const id = identifier(original(physical, attrs, "id"), "Node ID");
    ids.set(physical, id);
    return { id, kind: original(attrs.get("kind") ?? "node", attrs, "kind"), properties: properties(attrs, false, labels) };
  });
  return finishGraph(directed, nodeRecords, edges.map(({ from, to, attrs }) => {
    const id = attrs.get("id");
    requireGraph(id !== undefined || !attrs.has("mayotray_id"), "DOT edge identity needs an id");
    const rawWeight = attrs.get("weight");
    const edgeWeight: Edge["weight"] = rawWeight === undefined ? null : weight(exactInteger(rawWeight));
    return { id: id === undefined ? undefined : original(id, attrs, "id"), from: ids.get(from)!, to: ids.get(to)!,
      kind: original(attrs.get("kind") ?? "edge", attrs, "kind"), weight: edgeWeight, properties: properties(attrs, true, labels) };
  }));
}
