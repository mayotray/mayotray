import { createN8nCodec, N8nError } from "@mayotray/pipeline/n8n";
import { createPipeline } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { expect, it } from "vitest";
import { routingWorkflow } from "./routing-workflow.js";

const codec = createN8nCodec();
const partial = { partial: true };
const node = (id: string, name: string, type: string, typeVersion: number, parameters: object = {}) =>
  ({ id, name, type: `n8n-nodes-base.${type}`, typeVersion, parameters, position: [120, -40] });
const start = node("start", "Start", "manualTrigger", 1);
const end = node("end", "Done", "noOp", 1);
const link = (node: string, index = 0) => ({ node, type: "main", index });
const sequence = (middle: typeof start) => ({
  name: "Sample", nodes: [start, middle, end],
  connections: { Start: { main: [[link(middle.name)]] }, [middle.name]: { main: [[link("Done")]] } },
});
const test = (rightValue: string | number) => ({
  options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
  combinator: "and",
  conditions: [{
    id: "decision", leftValue: "={{ $json.tier }}", rightValue,
    operator: typeof rightValue === "number" ? { type: "number", operation: "gte" }
      : { type: "string", operation: "equals" },
  }],
});

it("imports a named n8n DAG, preserving ordered ports, merge inputs, version and layout through JSON export", () => {
  const workflow = {
    name: "Route orders", versionCounter: 7, settings: { executionOrder: "v1" }, active: false, pinData: {},
    nodes: [
      start,
      node("build", "Build item", "set", 3.4, {
        assignments: { assignments: [
          { id: "qty", name: "tier", type: "number", value: 2 },
          { name: "label", type: "string", value: "={{ $json.title }}" },
          { name: "ready", type: "boolean", value: false },
          { name: "note", type: "string", value: "2" },
        ] }, includeOtherFields: true, options: {},
      }),
      node("choice", "Priority?", "if", 2.2, { conditions: test(2), options: {} }),
      node("ship", "Ship", "httpRequest", 4.2, { method: "POST", url: "https://example.invalid/ship", options: {} }),
      node("wait", "Hold", "wait", 1.1, { resume: "timeInterval", amount: 2, unit: "minutes" }),
      node("merge", "Collect", "merge", 3.2, { mode: "append", numberInputs: 2 }),
      end,
    ],
    connections: {
      "Priority?": { main: [[link("Ship")], [link("Hold")]] },
      Start: { main: [[link("Build item")]] },
      "Build item": { main: [[link("Priority?")]] },
      Ship: { main: [[link("Collect")]] }, Hold: { main: [[link("Collect", 1)]] },
      Collect: { main: [[link("Done")]] },
    },
  };
  const original = structuredClone(workflow);
  const imported = codec.import(workflow);
  expect(workflow).toEqual(original);
  expect(imported.losses).toEqual([]);
  const { definition } = imported;
  expect(definition.version).toBe(7);
  expect(definition.nodes).toMatchObject([
    { id: "start", kind: "trigger", name: "Start", position: [120, -40] },
    { kind: "transform", keepInput: true, mappings: [
      { key: "tier", value: { kind: "i64Decimal", value: "2" } }, { key: "label", source: "title" },
      { key: "ready", value: { kind: "bool", value: false } }, { key: "note", value: { kind: "text", value: "2" } },
    ] },
    { kind: "branch", rules: [{ field: "tier", op: "gte", value: { kind: "i64Decimal", value: "2" }, port: "true" }] },
    { kind: "action", target: "https://example.invalid/ship", method: "POST" },
    { kind: "delay", delayMs: 120000 },
    { kind: "join", mode: "all" },
    { kind: "sink" },
  ]);
  expect(definition.edges.slice(2, 6)).toEqual([
    { from: "choice", to: "ship", port: "true", input: 0 },
    { from: "choice", to: "wait", port: "default", input: 0 },
    { from: "ship", to: "merge", port: "main", input: 0 },
    { from: "wait", to: "merge", port: "main", input: 1 },
  ]);
  const exported = codec.export(definition);
  expect(exported.losses).toEqual([]);
  expect(exported.workflow.connections).toEqual(workflow.connections);
  expect(exported.workflow.nodes.map(n => n.type)).toEqual(workflow.nodes.map(n => n.type));
  expect(codec.import(JSON.parse(JSON.stringify(exported.workflow)))).toEqual(imported);
});

it("round-trips a webhook, switch output labels, fan-out and named connector without confusing node names and ids", () => {
  const workflow = {
    name: "Route",
    nodes: [
      node("start", "Start", "webhook", 2.1, { path: "inbound", httpMethod: "POST" }),
      node("switch", "Route", "switch", 3.2, {
        mode: "rules", rules: { values: ["gold", "silver"].map(outputKey => ({
          outputKey, renameOutput: true, conditions: test(outputKey),
        })) }, options: { fallbackOutput: "extra" },
      }),
      node("fork", "Copy", "noOp", 1),
      { ...node("send", "Send", "connector", 1, { target: "mail", method: "send" }), type: "mayotray.connector" },
      end,
    ],
    connections: {
      Start: { main: [[link("Route")]] }, Route: { main: [[link("Copy")], [link("Send")], [link("Done")]] },
      Copy: { main: [[link("Send"), link("Done")]] },
    },
  };
  const imported = codec.import(workflow);
  expect(imported.definition.nodes).toMatchObject([
    { kind: "trigger", target: "inbound", method: "POST" },
    { kind: "branch", rules: [{ port: "gold" }, { port: "silver" }] },
    { kind: "fan_out" }, { kind: "action", target: "mail", method: "send" }, { kind: "sink" },
  ]);
  expect(imported.definition.edges.map(e => e.port)).toEqual(["main", "gold", "silver", "default", "main", "main"]);
  expect(codec.import(codec.export(imported.definition).workflow)).toEqual(imported);
});

it("preserves an executable workflow reference as host data, never as embedded workflow code", () => {
  const child = node("mid", "Child", "executeWorkflow", 1.2, {
    source: "database", workflowId: { __rl: true, mode: "id", value: "child-1" }, options: { waitForSubWorkflow: true },
  });
  const imported = codec.import(sequence(child));
  expect(imported.definition.nodes[1]).toMatchObject({ kind: "action", target: "workflow:child-1", method: "execute" });
  expect(codec.export(imported.definition).workflow.nodes[1]).toEqual(child);
  for (const parameters of [
    { source: "parameter", workflowJson: "private" },
    { workflowId: "={{ $env.private }}" },
    { workflowId: "private", options: { waitForSubWorkflow: false } },
  ]) {
    const source = sequence({ ...child, parameters });
    expect(() => codec.import(source)).toThrow(N8nError);
    expect(JSON.stringify(codec.import(source, partial))).not.toContain("private");
  }
});

it("accepts the full native default fields without treating them as extra behavior", () => {
  const { workflow, losses } = codec.export({
    version: 1, name: "Copy", edges: [{ from: "start", to: "copy" }],
    nodes: [
      { id: "start", kind: "trigger" },
      {
        id: "copy", name: "", kind: "transform", position: [], target: "", method: "", rules: [], keepInput: false,
        delayMs: 0, mode: "all", retry: { maxAttempts: 1, backoffMs: 0, fallbackPort: "" },
        mappings: [{ key: "out", source: "input", prefix: "", suffix: "", value: null }],
      },
    ],
  });
  expect(losses).toEqual([]);
  expect(workflow.connections.start).toEqual({ main: [[link("copy")]] });
  expect(codec.import(workflow).definition.nodes[1]?.mappings).toEqual([{ key: "out", source: "input" }]);
});

it("fails closed and replaces each unsupported node with one inert action and a redacted location", () => {
  const secret = "do-not-copy";
  const request = node("mid", "Request", "httpRequest", 4.2, { url: "https://example.invalid" });
  const unsafe = [
    { ...request, credentials: { httpBasicAuth: { id: secret } } },
    { ...request, parameters: { url: `https://name:${secret}@example.invalid` } },
    { ...request, parameters: { url: `https://example.invalid/?token=${secret}` } },
    { ...request, parameters: { url: `={{ $env.${secret} }}` } },
    { ...request, parameters: { url: "https://example.invalid", headerParameters: { authorization: secret } } },
    { ...request, typeVersion: 99 },
    { ...request, pollTimes: { item: [secret] } },
    node("mid", "Unsafe", "code", 2, { jsCode: secret }),
    node("mid", "Unsafe", "scheduleTrigger", 1, { rule: { interval: [secret] } }),
    node("mid", "Unsafe", "set", 3.4, {
      assignments: { assignments: [{ name: "apiKey", type: "string", value: secret }] },
    }),
    node("mid", "Unsafe", "set", 3.4, {
      assignments: { assignments: [{ name: "x", type: "string", value: `={{ $json.x + '${secret}' }}` }] },
    }),
    node("mid", "Unsafe", "if", 2.2, { conditions: { ...test("yes"), conditions: [
      { ...test("yes").conditions[0], leftValue: `={{ $json.tier.toString('${secret}') }}` },
    ] } }),
    node("mid", "Unsafe", "wait", 1.1, { resume: "webhook", webhookId: secret }),
    node("mid", "Unsafe", "merge", 3.2, { mode: "combine" }),
  ];
  for (const item of unsafe) {
    const source = sequence(item);
    for (const options of [undefined, {}, { partial: false }]) {
      expect(() => codec.import(source, options)).toThrowError(expect.objectContaining({
        code: "Unsupported", location: "/nodes/1",
      }));
    }
    const result = codec.import(source, partial);
    expect(result.losses).toEqual([{ code: "Unsupported", location: "/nodes/1", detail: expect.any(String) }]);
    expect(result.definition.nodes[1]).toEqual({
      id: "mid", name: item.name, kind: "action", position: [120, -40], target: "opaque",
    });
    expect(result.definition.edges.map(e => [e.from, e.to])).toEqual([["start", "mid"], ["mid", "end"]]);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(codec.import(source, partial)).toEqual(result);
    expect(() => codec.export(result.definition)).toThrow(N8nError);
    const exported = codec.export(result.definition, partial);
    expect(exported.workflow.nodes[1]?.type).toBe("mayotray.opaque");
    expect(codec.import(exported.workflow, partial).definition).toEqual(result.definition);
  }
});

it("reports metadata and multiple opaque outputs in stable order, retaining topology but not settings", () => {
  const workflow = {
    ...sequence(node("mid", "Split", "code", 2, { jsCode: "private" })),
    meta: { credentials: { id: "private" } }, settings: { errorWorkflow: "private" },
    connections: { Start: { main: [[link("Split")]] }, Split: { main: [[link("Done")], [], [link("Done")]] } },
  };
  expect(() => codec.import(workflow)).toThrowError(expect.objectContaining({
    code: "Unsupported", message: expect.not.stringContaining("private"),
  }));
  const imported = codec.import(workflow, partial);
  expect(imported.losses.map(l => l.location)).toEqual(["/", "/nodes/1"]);
  expect(JSON.stringify(imported)).not.toContain("private");
  expect(codec.export(imported.definition, partial).workflow.connections).toEqual(workflow.connections);
});

it("rejects lossy native exports, including structured Link errors, without leaking node settings", () => {
  const { definition } = codec.import(sequence(node("mid", "Send", "wait", 1.1, { amount: 1, unit: "seconds" })));
  for (const behavior of [
    { kind: "join", mode: "first" },
    { kind: "action", method: "GET", target: "https://private@example.invalid" },
    { kind: "action", target: "queue", method: "publish", retry: { maxAttempts: 3, backoffMs: 100 } },
    { kind: "delay", delayMs: 1, extra: "private" },
    { kind: "transform", mappings: [{ key: "x", value: { kind: "errorCode", value: "#DIV/0!" } }] },
    { kind: "transform", mappings: [{ key: "x", value: { kind: "i64Decimal", value: "9007199254740993" } }] },
    { kind: "transform", mappings: [{ key: "x", source: "y", prefix: "private" }] },
  ]) {
    const data = { ...definition, nodes: [definition.nodes[0], { id: "mid", ...behavior }, definition.nodes[2]] } as never;
    expect(() => codec.export(data)).toThrow(N8nError);
    const { workflow, losses } = codec.export(data, partial);
    expect(losses).toEqual([{ code: "Unsupported", location: "/nodes/1", detail: expect.any(String) }]);
    expect(JSON.stringify({ workflow, losses })).not.toMatch(/private|DIV\/0|9007199254740993/);
    expect(codec.import(workflow, partial).definition.edges).toEqual(definition.edges);
  }
});

it("does not salvage ambiguous identities, broken references, malformed arrays or excessive input", () => {
  const source = sequence(node("mid", "Hold", "wait", 1.1, { amount: 1, unit: "seconds" }));
  const cycle: Record<string, unknown> = {};
  cycle.loop = cycle;
  const badInputs = [
    null, {}, { ...source, nodes: [] }, { ...source, nodes: Array(129).fill(start) },
    { ...source, nodes: [start, { ...end, id: "start" }] },
    { ...source, nodes: [start, { ...end, name: "Start" }] },
    { ...source, nodes: [start, { ...end, position: [1.5, 2] }] },
    { ...source, nodes: new Array(3) }, { ...source, connections: { Unknown: { main: [] } } },
    { ...source, connections: { Start: { main: [[link("Missing")]] } } },
    { ...source, connections: { Start: { main: [[link("Done", -1)]] } } },
    { ...source, connections: { Start: { main: [[link("Done")], [link("Hold")]] } } },
    { ...source, connections: { Start: { main: [Array(512).fill(link("Hold"))] }, Hold: { main: [[link("Done")]] } } },
    { ...source, nodes: [...source.nodes, cycle] }, { ...source, name: "\ud800" },
    { ...source, pinData: "x".repeat(1_048_577) }, { ...source, name: "x".repeat(4097) },
  ];
  for (const options of [undefined, partial]) {
    for (const data of badInputs) expect(() => codec.import(data, options)).toThrow(N8nError);
  }
  const { definition } = codec.import(source);
  expect(() => codec.export({ ...definition, version: 0 }, partial)).toThrow(N8nError);
  expect(() => codec.export({ ...definition, edges: [{ from: "start", to: "unknown" }] }, partial)).toThrow(N8nError);
});

it("never invokes accessors, opts into partial mode by coercion, or aliases object prototype properties", () => {
  let reads = 0;
  const getter = { get partial() { reads++; return true; } };
  const raw = sequence(node("mid", "__proto__", "wait", 1.1, { amount: 1.001, unit: "seconds" }));
  const { definition } = codec.import(raw);
  expect(definition.nodes[1]?.delayMs).toBe(1001);
  expect(codec.import(codec.export(definition).workflow).definition).toEqual(definition);
  for (const options of [getter, null, { partial: 1 }, { other: true, partial: true }, Object.create(partial)]) {
    expect(() => codec.import(raw, options)).toThrow(N8nError);
    expect(() => codec.export(definition, options)).toThrow(N8nError);
  }
  expect(() => codec.import({ ...raw, pinData: getter }, partial)).toThrow(N8nError);
  expect(reads).toBe(0);
});

it("resolves legacy name-only exports without matching generated identifiers", () => {
  const workflow = {
    nodes: [
      { name: "Start", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, parameters: {} },
      { name: "node-1", type: "n8n-nodes-base.executeWorkflow", typeVersion: 1, parameters: { workflowId: "child" } },
      { ...end, id: "node-2" },
    ],
    connections: { Start: { main: [[link("node-1")]] }, "node-1": { main: [[link("Done")]] } },
  };
  const imported = codec.import(workflow);
  expect(imported.definition.nodes.map(n => n.id)).toEqual(["node-3", "node-4", "node-2"]);
  expect(imported.definition.edges).toEqual([
    { from: "node-3", to: "node-4", port: "main", input: 0 },
    { from: "node-4", to: "node-2", port: "main", input: 0 },
  ]);
  expect(imported.losses.map(l => l.location)).toEqual(["/name", "/nodes/0/id", "/nodes/1/id"]);
  expect(codec.import({ ...workflow, name: "" }, partial)).toEqual(imported);
  for (const connections of [
    { "node-3": { main: [[link("Done")]] } }, { Start: { main: [[link("node-4")]] } },
  ]) expect(() => codec.import({ ...workflow, connections }, partial)).toThrow(N8nError);
});

it.each([4, 9, 14])("preserves every edge and native retry for a %i-region webhook", arms => {
  const source = routingWorkflow(arms, "mixed");
  const result = codec.import(source);
  expect(result).toEqual(codec.import(routingWorkflow(arms, "id")));
  expect(result).toEqual(codec.import(routingWorkflow(arms, "name")));
  expect(JSON.stringify(result)).not.toContain("private");
  const { definition, losses } = result;
  const { nodes } = definition;
  expect(nodes).toHaveLength(4 * arms + 4);
  expect(nodes[0]).toMatchObject({ kind: "trigger", method: "POST", target: "orders" });
  expect(nodes[1]).toMatchObject({ kind: "branch" });
  expect(nodes.at(-2)).toMatchObject({ kind: "join", mode: "all" });
  expect(nodes.at(-1)).toMatchObject({ kind: "sink" });
  expect(losses.filter(l => l.code === "OmittedMetadata" && !l.location.startsWith("/nodes")).map(l => l.location))
    .toEqual(["/id", "/description", "/notes", "/active", "/settings", "/meta", "/pinData", "/versionId", "/tags",
      "/staticData", "/triggerCount"]);
  const edge = (from: number, to: number, port = "main", input = 0) =>
    ({ from: nodes[from]!.id, to: nodes[to]!.id, port, input });
  const merge = nodes.length - 2;
  const expected = [edge(0, 1)];
  for (let i = 0; i < arms; i++) expected.push(edge(1, i * 4 + 2, i === arms - 1 ? "default" : `region${i}`));
  for (let i = 0; i < arms; i++) {
    const send = 3 + 4 * i;
    expect(nodes[send]).toMatchObject({
      kind: "action", method: "POST", target: `https://example.invalid/orders/${i}`,
      retry: { maxAttempts: 2, backoffMs: 500, fallbackPort: "error" },
    });
    expect(losses).toContainEqual(expect.objectContaining({
      code: "CredentialRequired", location: `/nodes/${send}/credentials`,
    }));
    expected.push(edge(send - 1, send), edge(send, send + 1), edge(send, send + 2, "error"),
      edge(send + 1, merge, "main", 2 * i), edge(send + 2, merge, "main", 2 * i + 1));
  }
  expected.push(edge(merge, merge + 1));
  expect(definition.edges).toEqual(expected);

  const kit = createPipeline({ wasm: loadPipelineWasm() });
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [{ op: "setDefinition", definition }] });
  expect(kit.audit({ state })).toEqual([]);
  const runId = "job";
  const command = `${runId}/${nodes[3]!.id}`;
  const plan = kit.preview({ state, ctx, edits: [
    { op: "startRun", runId, atUtc: 0, payload: [{ key: "region", value: { kind: "text", value: "0" } }] },
    { op: "advance", runId, result: { commandId: `${command}/1/action`, atUtc: 100, ok: false, error: "busy" } },
    { op: "advance", runId, result: { commandId: `${command}/1/retry`, atUtc: 600, ok: true } },
    { op: "advance", runId, result: { commandId: `${command}/2/action`, atUtc: 700, ok: false, error: "busy" } },
  ] });
  expect(plan.commands.map(c => [c.kind, c.wakeAtUtc])).toEqual([["action", 0], ["retry", 600], ["action", 0]]);
  const steps = plan.state.runs[0]!.steps;
  expect(steps[3]).toMatchObject({ attempts: 2, port: "error" });
  expect(steps[4]?.status).toBe("skipped");
  expect(steps[5]?.status).toBe("completed");
  expect(steps.at(-1)?.output).toContainEqual({ key: "status", value: { kind: "text", value: "pending" } });
  const success = kit.preview({ state, ctx, edits: [
    { op: "startRun", runId, atUtc: 0, payload: [{ key: "region", value: { kind: "text", value: "other" } }] },
    { op: "advance", runId, result: { commandId: `${runId}/${nodes[merge - 3]!.id}/1/action`, atUtc: 100, ok: true } },
  ] });
  expect(success.state.runs[0]!.steps.at(-1)?.output)
    .toContainEqual({ key: "status", value: { kind: "text", value: "accepted" } });
});

it("reports host-owned settings without echoing reference components or dropping the action", () => {
  const request = {
    ...node("mid", "Send", "httpRequest", 4.2, {
      url: "https://example.invalid/send", authentication: "predefinedCredentialType", nodeCredentialType: "request",
    }),
    retryOnFail: true, continueOnFail: true, alwaysOutputData: true,
    credentials: { request: { kind: "secret_ref", key: "private-key", scope: "private-scope" } },
  };
  const result = codec.import(sequence(request));
  expect(result.definition.nodes[1]).toMatchObject({ kind: "action", retry: { maxAttempts: 3, backoffMs: 1000 } });
  expect(result.losses.map(l => l.location)).toEqual([
    "/nodes/1/credentials", "/nodes/1/alwaysOutputData", "/nodes/1/waitBetweenTries", "/nodes/1/continueOnFail",
  ]);
  expect(JSON.stringify(result)).not.toContain("private");
  const inactiveRetry = { ...request, onError: "continueRegularOutput", continueOnFail: false,
    retryOnFail: false, maxTries: 4, waitBetweenTries: 500 };
  const regular = codec.import(sequence(inactiveRetry));
  expect(regular.definition.nodes[1]?.retry).toBeUndefined();
  expect(regular.losses.map(l => l.location)).toContain("/nodes/1/onError");
  for (const extra of [
    { credentials: { request: { id: "private", name: "private", password: "private" } } },
    { credentials: { request: { ...request.credentials.request, value: "private" } } },
    { credentials: { request: "private" } }, { credentials: {} }, { onError: "private" }, { disabled: true },
  ]) {
    const source = sequence({ ...request, ...extra });
    expect(() => codec.import(source)).toThrowError(expect.objectContaining({
      code: "Unsupported", message: expect.not.stringContaining("private"),
    }));
    const stub = codec.import(source, partial);
    expect(stub.definition.nodes[1]?.target).toBe("opaque");
    expect(JSON.stringify(stub)).not.toContain("private");
  }
});

it("keeps aliases unambiguous and rejects malformed controls and metadata in either mode", () => {
  const mid = node("00000000-0000-4000-8000-000000000001", "Send", "httpRequest", 4.2, {
    url: "https://example.invalid",
  });
  const base = sequence(mid);
  for (const label of [`Send-${mid.id}`, `Send (${mid.id})`, mid.id]) {
    expect(codec.import({ ...base, connections: { Start: { main: [[link(label)]] } } }).definition.edges)
      .toEqual([{ from: start.id, port: "main", to: mid.id, input: 0 }]);
  }
  for (const invalid of [
    ...[{ maxTries: 9 }, { waitBetweenTries: -1 }, { onError: 1 }, { alwaysOutputData: "true" },
      { continueOnFail: true, onError: "stopWorkflow" }, { retryOnFail: 0 }].map(flags => sequence({ ...mid, ...flags })),
    { ...base, nodes: [start, mid, { ...end, id: "Send" }] },
    { ...base, connections: { ...base.connections, [mid.id]: { main: [] } } },
    { ...base, connections: { Start: { main: [[link(`Done-${mid.id}`)]] } } },
    { ...base, connections: { Start: { main: [[link(`error-handler-${mid.id}`)]] } } },
    { ...base, settings: { executionTimeout: "300" } }, { ...base, active: 1 }, { ...base, id: [] },
    { ...base, triggerCount: -1 }, { ...base, pinData: { Start: "private" } }, { ...base, meta: [] },
    { ...base, tags: [false] }, { ...base, staticData: "private" }, { ...base, versionId: {} },
  ]) {
    for (const options of [undefined, partial]) expect(() => codec.import(invalid, options)).toThrow(N8nError);
  }
});

it("marks absent generated error handlers as unbound only in partial mode, never as self-loops", () => {
  const id = "00000000-0000-4000-8000-000000000123";
  const target = `error-handler-${id}`;
  const workflow = {
    name: "Handlers", nodes: [{ ...start, id }],
    connections: { [id]: { main: [[link(target)], [link(`${target}-abcd9876`)]] } },
  };
  expect(() => codec.import(workflow)).toThrow(N8nError);
  const result = codec.import(workflow, partial);
  expect(result.losses.map(l => l.code)).toEqual(["UnresolvedErrorHandler", "UnresolvedErrorHandler", "Unsupported"]);
  expect(result.definition.nodes.map(n => n.target)).toEqual(["opaque", "opaque", "opaque"]);
  expect(result.definition.edges).toEqual([
    { from: id, port: "main", to: target, input: 0 }, { from: id, port: "output1", to: `${target}-abcd9876`, input: 0 },
  ]);
  const full = Array.from({ length: 127 }, (_, i) => node(`id${i}`, `Node ${i}`, "noOp", 1));
  expect(() => codec.import({ ...workflow, nodes: [...workflow.nodes, ...full] }, partial))
    .toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
  for (const invalid of [link(`${target}-extra`), link(target, 1), link(`wrong-${id}`)]) {
    expect(() => codec.import({ ...workflow, connections: { [id]: { main: [[invalid]] } } }, partial)).toThrow(N8nError);
  }
});
