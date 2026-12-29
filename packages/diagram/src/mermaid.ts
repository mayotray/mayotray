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

function readId(token: string, line: number): string {
  const id = token.slice(2).replace(/_(\d\d)/g, (_, code) => String.fromCharCode(Number(code)));
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(id) || encodedId(id) !== token.slice(2)) invalid(line);
  return id;
}

function readLabel(token: string, line: number): string {
  const value = token.replace(/#(\d{2,3});/g, (_, code) => String.fromCharCode(Number(code)));
  if (!/^[ -~]{1,64}$/.test(value) || quote(value) !== token) invalid(line);
  return value;
}

export function fromMermaid(text: string): DiagramEdit[] {
  if (typeof text !== "string") throw new TypeError("Expected Mermaid text");
  if (text.length > 512 * 1024) throw new RangeError("Mermaid input too large");
  if (/[^\t\r\n -~]|\r(?!\n)/.test(text)) throw new SyntaxError("Expected ASCII with LF or CRLF");
  const lines = text.split(/\r?\n/, 1025);
  if (lines.length > 1024) throw new RangeError("Too many Mermaid lines");
  if (lines[0]?.trim() !== "flowchart LR") invalid(1);

  const nodes = new Map<string, NodeSpec>();
  const edges = new Map<string, EdgeSpec>();
  const groups = new Map<string, GroupSpec>();
  let members: string[] | undefined;
  let line = 1;
  function entity(key: string): string | null {
    const next = lines[line]?.trim().match(/^%% entity (\w+) ([A-Za-z0-9_.:-]{1,64})$/);
    if (!next) return null;
    line++;
    if (next[1] !== key) invalid(line);
    return next[2]!;
  }

  while (line < lines.length) {
    const item = lines[line++]!.trim();
    if (!item) continue;
    if (item === "end") {
      if (!members?.length) invalid(line);
      members.sort();
      members = undefined;
      continue;
    }
    const group = item.match(/^subgraph (g_\w{1,192}) \["([^"]{1,320})"\]$/);
    if (group) {
      const groupId = readId(group[1]!, line);
      if (members || groups.has(groupId) || groups.size >= 32) invalid(line);
      members = [];
      groups.set(groupId, { groupId, label: readLabel(group[2]!, line), nodeIds: members });
      continue;
    }
    const node = item.match(/^(n_\w{1,192})\["([^"]{1,320})"\]$/);
    if (node) {
      const nodeId = readId(node[1]!, line);
      if (nodes.has(nodeId) || nodes.size >= 128) invalid(line);
      nodes.set(nodeId, { nodeId, label: readLabel(node[2]!, line), entityId: entity(node[1]!) });
      members?.push(nodeId);
      continue;
    }
    const edge = item.match(/^(n_\w{1,192}) (e_\w{1,192})@-->(?:\|"([^"]{1,320})"\|)? (n_\w{1,192})$/);
    if (!edge || members) invalid(line);
    const from = readId(edge[1]!, line);
    const edgeId = readId(edge[2]!, line);
    const to = readId(edge[4]!, line);
    if (!nodes.has(from) || !nodes.has(to) || edges.has(edgeId) || edges.size >= 256) invalid(line);
    const label = edge[3] ? readLabel(edge[3], line) : "";
    edges.set(edgeId, { edgeId, from, to, label, entityId: entity(edge[2]!) });
  }
  if (members) invalid(line);
  const edits: DiagramEdit[] = [];
  for (const id of [...nodes.keys()].sort()) edits.push({ op: "addNode", node: nodes.get(id)! });
  for (const id of [...edges.keys()].sort()) edits.push({ op: "connect", edge: edges.get(id)! });
  for (const id of [...groups.keys()].sort()) edits.push({ op: "group", group: groups.get(id)! });
  return edits;
}
