import { check, id, integer, json, limit, list, object, only, policy, port, support, text } from "./n8n-guards.js";
import type { N8nLoss, N8nOptions, ObjectData } from "./n8n-guards.js";
import { decodeNode, encodeNode } from "./n8n-nodes.js";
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

function identities(value: unknown, native: boolean) {
  const ids = new Set<string>();
  const names = new Set<string>();
  const nodes = list(value, 128);
  check(nodes.length > 0);
  return nodes.map(entry => {
    const raw = object(entry);
    const key = id(raw.id);
    const label = native && (raw.name === undefined || raw.name === "") ? key : name(raw.name);
    check(!ids.has(key) && !names.has(label));
    ids.add(key);
    names.add(label);
    const coords = raw.position === undefined ? [] : list(raw.position, 2);
    check(coords.length === 2 || (coords.length === 0 && (native || raw.position === undefined)));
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

function readWorkflow(input: unknown, options?: N8nOptions): N8nImportResult {
  const { convert, losses } = policy(options);
  const data = json(input);
  convert("/", () => {
    only(data, "name", "versionCounter", "nodes", "connections", "active", "settings", "pinData", "tags");
    support(data.active === undefined || data.active === false, "Workflow activation is host-owned");
    if (data.settings !== undefined) {
      const settings = only(data.settings, "executionOrder");
      support(settings.executionOrder === undefined || settings.executionOrder === "v1", "Unsupported execution order");
    }
    if (data.pinData !== undefined) only(data.pinData);
    if (data.tags !== undefined) support(Array.isArray(data.tags) && data.tags.length === 0, "Tags are unsupported");
  }, () => {});
  const workflowName = name(data.name);
  const version = data.versionCounter === undefined ? 1 : integer(data.versionCounter, 1, 0xffffffff);
  const records = identities(data.nodes, false);
  const ids = new Map(records.map(n => [n.name, n.id]));
  const connections = object(data.connections);
  check(Object.keys(connections).every(label => ids.has(label)));
  const inputs = new Map<string, number>();
  let count = 0;
  const outputs = records.map(n => {
    if (!Object.hasOwn(connections, n.name)) return [];
    const group = only(connections[n.name], "main");
    return list(group.main, 128).map(output => list(output, 512).map(entry => {
      limit(++count <= 512);
      const c = only(entry, "node", "type", "index");
      check(c.type === "main" && typeof c.node === "string");
      const to = ids.get(c.node);
      check(to !== undefined);
      const input = integer(c.index, 0, 127);
      inputs.set(to, Math.max(inputs.get(to) ?? 0, input + 1));
      return { to, input };
    }));
  });
  const edges: Edge[] = [];
  const nodes = records.map(({ raw, ...identity }, index): Node => {
    const outgoing = outputs[index]!;
    const arity = inputs.get(identity.id) ?? 0;
    const node = convert<Omit<Node, "id">>(`/nodes/${index}`, () => {
      const decoded = decodeNode(raw, outgoing.some(group => group.length), arity);
      check(arity <= 1 || decoded.kind === "join");
      check(outgoing.length <= (decoded.rules?.length ?? 0) + 1);
      return decoded;
    }, () => ({ kind: "action", target: "opaque" }));
    outgoing.forEach((group, output) => {
      const port = node.rules ? node.rules[output]?.port ?? "default" : stubPort(output);
      for (const edge of group) edges.push({ from: identity.id, port, ...edge });
    });
    return { ...identity, ...node };
  });
  return { definition: { name: workflowName, version, nodes, edges }, losses };
}

function writeWorkflow(input: Definition, options?: N8nOptions): N8nExportResult {
  const { convert, losses } = policy(options);
  const data = json(input);
  convert("/", () => { only(data, "name", "version", "nodes", "edges"); }, () => {});
  const workflowName = name(data.name);
  const versionCounter = integer(data.version, 1, 0xffffffff);
  const records = identities(data.nodes, true);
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
