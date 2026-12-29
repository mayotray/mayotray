import { check, id, integer, json, limit, list, object, only, policy, port, support, text } from "./n8n-guards.js";
import type { N8nLoss, N8nOptions, ObjectData } from "./n8n-guards.js";
import { importNode, metadata } from "./n8n-import.js";
import { encodeNode } from "./n8n-nodes.js";
import type { Definition, Edge, Node } from "./types.js";

export { N8nError } from "./n8n-guards.js";
export type { N8nLoss, N8nOptions } from "./n8n-guards.js";
export type N8nConnection = { node: string; type: "main"; index: number };
export type N8nNode = {
  id: string; name: string; position: number[]; type: string; typeVersion: number; parameters: ObjectData;
};
export type N8nWorkflow = {
  name: string;
  versionCounter: number;
  nodes: N8nNode[];
  connections: Record<string, { main: N8nConnection[][] }>;
};
export type N8nImportResult = { definition: Definition; losses: N8nLoss[] };
export type N8nExportResult = { workflow: N8nWorkflow; losses: N8nLoss[] };

function name(value: unknown) {
  const result = text(value);
  check(result.trim().length > 0);
  return result;
}

function identities(value: unknown, importLosses?: N8nLoss[]) {
  const ids = new Set<string>();
  const names = new Set<string>();
  const nodes = list(value, 128).map(object);
  check(nodes.length > 0);
  const reserved = new Set(nodes.flatMap(node => [node.id, node.name]));
  let next = 1;
  return nodes.map((raw, index) => {
    let key: string;
    if (importLosses && raw.id === undefined) {
      do { key = `node-${next++}`; } while (reserved.has(key));
      importLosses.push({ code: "GeneratedIdentity", location: `/nodes/${index}/id`,
        detail: "Assigned a local node ID; connections still require the original name" });
    } else key = id(raw.id);
    const label = !importLosses && (raw.name === undefined || raw.name === "") ? key : name(raw.name);
    check(!ids.has(key) && !names.has(label));
    ids.add(key);
    names.add(label);
    const coords = raw.position === undefined ? [] : list(raw.position, 2);
    check(coords.length === 2 || (coords.length === 0 && (!importLosses || raw.position === undefined)));
    const position = coords.length ? coords.map(x => integer(x, Number.MIN_SAFE_INTEGER)) : [0, 0];
    return { raw, id: key, name: label, position };
  });
}

function stubPort(index: number) {
  return index === 0 ? "main" : `output${index}`;
}

function stubPorts(labels: string[]) {
  const unique = [...new Set(labels)];
  const numbered = Array.from({ length: 128 }, (_, index) => stubPort(index));
  const indices = unique.map(label => numbered.indexOf(label));
  return indices.includes(-1) ? unique : numbered.slice(0, Math.max(-1, ...indices) + 1);
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function references(records: ReturnType<typeof identities>) {
  const aliases = new Map<string, string | null>();
  function register(label: string, id: string) {
    aliases.set(label, aliases.has(label) && aliases.get(label) !== id ? null : id);
  }
  for (const { id, name, raw } of records) {
    register(name, id);
    if (raw.id === undefined) continue;
    register(id, id);
    if (!uuid.test(id)) continue;
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (slug) register(`${slug}-${id}`, id);
    for (const separator of ["", "-", "_", " ", ":"]) register(`${name}${separator}${id}`, id);
    register(`${name} (${id})`, id);
  }
  return aliases;
}

function generatedHandler(label: string, source: string) {
  const prefix = `error-handler-${source}`;
  return uuid.test(source) && label.startsWith(prefix) && /^(?:-[\da-f]{8})?$/.test(label.slice(prefix.length));
}

function readWorkflow(input: unknown, options?: N8nOptions): N8nImportResult {
  const { convert, losses, partial } = policy(options);
  const data = json(input);
  convert("/", () => metadata(data, losses), () => {});
  const unnamed = data.name === undefined || data.name === "";
  const workflowName = unnamed ? "Imported workflow" : name(data.name);
  if (unnamed) losses.push({ code: "GeneratedIdentity", location: "/name", detail: "Assigned a local workflow title" });
  const version = data.versionCounter === undefined ? 1 : integer(data.versionCounter, 1, 0xffffffff);
  const records = identities(data.nodes, losses);
  const aliases = references(records);
  const rawConnections = object(data.connections);
  const connections = new Map<string, unknown>();
  for (const [label, group] of Object.entries(rawConnections)) {
    const source = aliases.get(label);
    check(typeof source === "string" && !connections.has(source));
    connections.set(source, group);
  }
  const inputs = new Map<string, number>();
  const unresolved = new Set<string>();
  const handlers = new Set<string>();
  let count = 0;
  const outputs = records.map(n => {
    if (!connections.has(n.id)) return [];
    const group = only(connections.get(n.id), "main");
    return list(group.main, 128).map((output, index) => list(output, 512).map(entry => {
      limit(++count <= 512);
      const c = only(entry, "node", "type", "index");
      check(c.type === "main" && typeof c.node === "string");
      const input = integer(c.index, 0, 127);
      let to = aliases.get(c.node);
      if (to === undefined && partial && input === 0 && Array.isArray(output) && output.length === 1 &&
          Object.hasOwn(rawConnections, n.id) && generatedHandler(c.node, n.id)) {
        to = c.node;
        handlers.add(to);
        limit(records.length + handlers.size <= 128);
        unresolved.add(n.id);
        losses.push({ code: "UnresolvedErrorHandler", location: `/connections/${n.id}/main/${index}/0/node`,
          detail: "Missing generated error handler represented as an opaque endpoint for inspection only" });
      }
      check(typeof to === "string");
      inputs.set(to, Math.max(inputs.get(to) ?? 0, input + 1));
      return { to, input };
    }));
  });
  const edges: Edge[] = [];
  const nodes = records.map(({ raw, ...identity }, index): Node => {
    const outgoing = outputs[index]!;
    const arity = inputs.get(identity.id) ?? 0;
    const location = `/nodes/${index}`;
    const node = convert<Omit<Node, "id">>(location,
      () => importNode(raw, outgoing, arity, unresolved.has(identity.id), location, losses),
      () => ({ kind: "action", target: "opaque" }));
    outgoing.forEach((group, output) => {
      const port = node.rules ? node.rules[output]?.port ?? "default"
        : output === 1 && node.retry?.fallbackPort ? node.retry.fallbackPort : stubPort(output);
      for (const edge of group) edges.push({ from: identity.id, port, ...edge });
    });
    return { ...identity, ...node };
  });
  for (const id of handlers) nodes.push({ id, name: id, position: [0, 0], kind: "action", target: "opaque" });
  return { definition: { name: workflowName, version, nodes, edges }, losses };
}

function writeWorkflow(input: Definition, options?: N8nOptions): N8nExportResult {
  const { convert, losses } = policy(options);
  const data = json(input);
  convert("/", () => { only(data, "name", "version", "nodes", "edges"); }, () => {});
  const workflowName = name(data.name);
  const versionCounter = integer(data.version, 1, 0xffffffff);
  const records = identities(data.nodes);
  const names = new Map(records.map(n => [n.id, n.name]));
  const inputs = new Map<string, number>();
  const edges = list(data.edges, 512).map(entry => {
    const e = only(entry, "from", "to", "port", "input");
    const from = id(e.from);
    const to = id(e.to);
    const target = names.get(to);
    check(names.has(from) && target !== undefined);
    const label = e.port === undefined ? "main" : port(e.port);
    const index = e.input === undefined ? 0 : integer(e.input, 0, 127);
    inputs.set(to, Math.max(inputs.get(to) ?? 0, index + 1));
    return { from, port: label, target, index };
  });
  const connections: N8nWorkflow["connections"] = Object.create(null);
  const nodes = records.map(({ raw, ...identity }, index) => {
    const outgoing = edges.filter(edge => edge.from === identity.id);
    const arity = inputs.get(identity.id) ?? 0;
    const { spec, ports } = convert(`/nodes/${index}`, () => {
      const spec = encodeNode(raw, outgoing.length > 0, arity);
      const ports = raw.kind === "branch" ? [...list(raw.rules, 32).map(x => port(object(x).port)), "default"] : ["main"];
      support(outgoing.every(edge => ports.includes(edge.port)) && (arity <= 1 || raw.kind === "join"),
        "Unsupported connection port");
      return { spec, ports };
    }, () => ({
      spec: { type: "mayotray.opaque", typeVersion: 1, parameters: { target: "opaque" } },
      ports: stubPorts(outgoing.map(edge => edge.port)),
    }));
    limit(ports.length <= 128);
    if (outgoing.length) {
      const main = ports.map((): N8nConnection[] => []);
      for (const edge of outgoing) {
        main[ports.indexOf(edge.port)]!.push({ node: edge.target, type: "main", index: edge.index });
      }
      connections[identity.name] = { main };
    }
    return { ...identity, ...spec };
  });
  const workflow = { name: workflowName, versionCounter, nodes, connections };
  json(workflow);
  return { workflow, losses };
}

export function createN8nCodec() {
  return { import: readWorkflow, export: writeWorkflow };
}

export type N8nCodec = ReturnType<typeof createN8nCodec>;
