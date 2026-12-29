import { label as validLabel } from "./labels.js";
import type { DiagramEdit, DiagramState, EdgeSpec, GroupSpec, Node, NodeSpec } from "./types.js";

function encodedId(id: string): string {
  return id.replace(/[_.:-]/g, c => `_${c.charCodeAt(0)}`);
}

function quote(label: string): string {
  return label.replace(/["#%$&<>\\`|]|^ | $| (?= )/g, c => `#${c.charCodeAt(0)};`);
}

export function encodeMermaid({ nodes, edges, groups }: DiagramState): string {
  const lines = ["flowchart LR"];
  const remaining = new Map(nodes.map(n => [n.nodeId, n]));
  function declare(node: Node, indent: string): void {
    const key = `n_${encodedId(node.nodeId)}`;
    lines.push(`${indent}${key}["${quote(node.label)}"]`);
    if (node.entityId !== null) lines.push(`${indent}%% entity ${key} ${node.entityId}`);
  }
  for (const group of groups) {
    lines.push(`  subgraph g_${encodedId(group.groupId)} ["${quote(group.label)}"]`);
    for (const id of group.nodeIds) {
      declare(remaining.get(id)!, "    ");
      remaining.delete(id);
    }
    lines.push("  end");
  }
  for (const node of remaining.values()) declare(node, "  ");
  for (const edge of edges) {
    const key = `e_${encodedId(edge.edgeId)}`;
    const label = edge.label ? `|"${quote(edge.label)}"|` : "";
    lines.push(`  n_${encodedId(edge.from)} ${key}@-->${label} n_${encodedId(edge.to)}`);
    if (edge.entityId !== null) lines.push(`  %% entity ${key} ${edge.entityId}`);
  }
  return lines.join("\n") + "\n";
}

function invalid(line: number): never {
  throw new SyntaxError(`Invalid or unsupported Mermaid at line ${line}`);
}

function readId(token: string, prefix: string, line: number): string {
  const encoded = token.startsWith(prefix);
  const id = encoded ? token.slice(2).replace(/_(\d\d)/g, (_, code) => String.fromCharCode(Number(code))) : token;
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(id) || encoded && encodedId(id) !== token.slice(2)) invalid(line);
  return id;
}

function readLabel(text: string, canonical: boolean, line: number): string {
  const quoted = text.startsWith('"');
  if (quoted && (!text.endsWith('"') || text.length < 2)) invalid(line);
  const token = quoted ? text.slice(1, -1) : text.trim();
  if (token.includes('"')) invalid(line);
  const value = token.replace(/#(\d{2,3});/g, (_, code) => String.fromCharCode(Number(code)));
  if (!validLabel(value) || canonical && quoted && quote(value) !== token) invalid(line);
  return value;
}

export type MermaidLoss = {
  code: "IgnoredFrontmatter" | "IgnoredDirective" | "IgnoredStyle" | "NormalizedDirection" | "FlattenedShape";
  line: number;
  detail: string;
};
export type MermaidImportReport = { edits: DiagramEdit[]; losses: MermaidLoss[] };

const shapes = new Map([["([", "])"], ["((", "))"], ["(", ")"], ["[", "]"], ["{", "}"]]);

export function fromMermaid(text: string): DiagramEdit[];
export function fromMermaid(text: string, options: { report: true }): MermaidImportReport;
export function fromMermaid(text: string, options?: { report: true }): DiagramEdit[] | MermaidImportReport {
  if (typeof text !== "string") throw new TypeError("Expected Mermaid text");
  const maxBytes = 512 * 1024;
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    throw new RangeError("Mermaid input too large");
  }
  if (!text.isWellFormed() || /\r(?!\n)|(?![\t\r\n])\p{Cc}|[\u2028\u2029\ufffe\uffff]/u.test(text)) {
    throw new SyntaxError("Expected UTF-8 with LF or CRLF");
  }
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/, 4097);
  if (lines.length > 4096) throw new RangeError("Too many Mermaid lines");

  const nodes = new Map<string, { token: string; node: NodeSpec; declared: boolean }>();
  const edges = new Map<string, EdgeSpec>();
  const unnamed: EdgeSpec[] = [];
  const groups = new Map<string, GroupSpec>();
  const groupAliases = new Set<string>();
  const losses: MermaidLoss[] = [];
  let members: string[] | undefined;
  let header = false;
  let frontmatter = false;
  let line = 0;
  let rest = "";

  function endpoint() {
    const token = rest.match(/^(?:[A-Za-z0-9_.]|:(?!::)|-(?!-)){1,194}/)?.[0];
    if (!token || token === "end" || groupAliases.has(token)) invalid(line);
    const nodeId = readId(token, "n_", line);
    rest = rest.slice(token.length).trimStart();
    const open = rest.match(/^\(\[|^\(\(|^[([{]/)?.[0];
    let label: string | undefined;
    if (open) {
      const close = shapes.get(open)!;
      rest = rest.slice(open.length);
      const end = rest.startsWith('"') ? rest.indexOf('"', 1) + 1 : rest.indexOf(close);
      if (end <= 0 || !rest.startsWith(close, end)) invalid(line);
      label = readLabel(rest.slice(0, end), token.startsWith("n_"), line);
      rest = rest.slice(end + close.length).trimStart();
      if (open !== "[") losses.push({ code: "FlattenedShape", line, detail: open + close });
    }
    const shape = rest.match(/^@\{\s*shape:\s*(rect|diam|round|stadium|circle)\s*\}/);
    if (shape) {
      if (shape[1] !== "rect") losses.push({ code: "FlattenedShape", line, detail: shape[1]! });
      rest = rest.slice(shape[0].length).trimStart();
    }
    const style = rest.match(/^:::[\w-]+/);
    if (style) {
      losses.push({ code: "IgnoredStyle", line, detail: ":::" });
      rest = rest.slice(style[0].length).trimStart();
    }
    const existing = nodes.get(nodeId);
    if (existing) {
      if (existing.token !== token || label !== undefined && existing.declared) invalid(line);
      if (label !== undefined) {
        existing.node.label = label;
        existing.declared = true;
      }
      return existing;
    }
    if (nodes.size >= 128 || token.startsWith("n_") && label === undefined) invalid(line);
    const node: NodeSpec = { nodeId, label: label ?? nodeId, entityId: null };
    const row = { token, node, declared: label !== undefined };
    nodes.set(nodeId, row);
    members?.push(nodeId);
    return row;
  }

  while (line < lines.length) {
    const item = lines[line++]!.trim().replace(/;$/, "").trimEnd();
    if (!item) continue;
    if (item.startsWith("%%")) {
      if (/^%%\s*entity\b/.test(item)) invalid(line);
      if (item.startsWith("%%{")) {
        losses.push({ code: "IgnoredDirective", line, detail: "%%{...}%%" });
        while (!lines[line - 1]!.trimEnd().endsWith("}%%")) {
          if (line === lines.length) invalid(line);
          line++;
        }
      }
      continue;
    }
    if (!header) {
      if (!frontmatter && item === "---") {
        losses.push({ code: "IgnoredFrontmatter", line, detail: "YAML" });
        frontmatter = true;
        while (line < lines.length && lines[line]!.trim() !== "---") line++;
        if (line === lines.length) invalid(line);
        line++;
        continue;
      }
      const direction = item.match(/^(?:flowchart|graph)\s+(LR|TD|TB|BT|RL)(?:;?\s+%%.*)?$/)?.[1];
      if (!direction) invalid(line);
      if (direction !== "LR") losses.push({ code: "NormalizedDirection", line, detail: direction });
      header = true;
      continue;
    }
    const style = item.match(/^(classDef|class|style|linkStyle)\s+[^;\s][^;]*$/);
    if (style) {
      losses.push({ code: "IgnoredStyle", line, detail: style[1]! });
      continue;
    }
    if (/^end(?:;?\s+%%.*)?$/.test(item)) {
      if (!members?.length) invalid(line);
      members.sort();
      members = undefined;
      continue;
    }
    const group = item.match(/^subgraph\s+([\w.:-]{1,194})(?:\s*\[(.*)\])?$/);
    if (group) {
      const groupId = readId(group[1]!, "g_", line);
      if (members || groups.has(groupId) || groups.size >= 32) invalid(line);
      if ([...nodes.values()].some(row => row.token === group[1])) invalid(line);
      groupAliases.add(group[1]!);
      members = [];
      const label = group[2] === undefined ? groupId : readLabel(group[2], group[1]!.startsWith("g_"), line);
      groups.set(groupId, { groupId, label, nodeIds: members });
      continue;
    }
    rest = item;
    const first = endpoint();
    let from = first.node.nodeId;
    let target: NodeSpec | EdgeSpec = first.node;
    let alias = first.token;
    while (rest && !/^;?\s*%%/.test(rest)) {
      if (edges.size + unnamed.length >= 256) invalid(line);
      const name = rest.match(/^([\w.:-]{1,194})@/);
      alias = name?.[1] ?? "";
      if (name) rest = rest.slice(name[0].length);
      const edgeId = alias ? readId(alias, "e_", line) : "";
      if (edges.has(edgeId)) invalid(line);
      let label = "";
      if (rest.startsWith("-->")) {
        rest = rest.slice(3).trimStart();
        if (rest.startsWith("|")) {
          const end = rest.indexOf("|", 1);
          if (end < 0) invalid(line);
          label = readLabel(rest.slice(1, end), alias.startsWith("e_"), line);
          rest = rest.slice(end + 1).trimStart();
        }
      } else {
        const end = rest.indexOf("-->", 2);
        if (!rest.startsWith("--") || end < 0) invalid(line);
        label = readLabel(rest.slice(2, end).trim(), false, line);
        rest = rest.slice(end + 3).trimStart();
      }
      const to = endpoint().node.nodeId;
      target = { edgeId, from, to, label, entityId: null };
      if (edgeId) edges.set(edgeId, target);
      else unnamed.push(target);
      from = to;
    }
    const entity = lines[line]?.trim().match(/^%% entity ([\w.:-]+) ([\w.:-]{1,64})$/);
    if (entity) {
      line++;
      if (entity[1] !== alias || target.entityId !== null) invalid(line);
      target.entityId = entity[2]!;
    }
  }
  if (members || !header) invalid(line || 1);
  let next = 1;
  for (const edge of unnamed) {
    while (edges.has(`e${next}`)) next++;
    edge.edgeId = `e${next++}`;
    edges.set(edge.edgeId, edge);
  }
  const edits: DiagramEdit[] = [];
  for (const id of [...nodes.keys()].sort()) edits.push({ op: "addNode", node: nodes.get(id)!.node });
  for (const id of [...edges.keys()].sort()) edits.push({ op: "connect", edge: edges.get(id)! });
  for (const id of [...groups.keys()].sort()) edits.push({ op: "group", group: groups.get(id)! });
  return options?.report ? { edits, losses } : edits;
}
