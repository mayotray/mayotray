import { describe, expect, it } from "vitest";
import { canonical } from "@mayotray/host";
import { createPipeline, type Definition, type Edit, type Payload, type Snapshot } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";

const client = createPipeline({ wasm: loadPipelineWasm() });
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const text = (key: string, value: string): Payload => [{ key, value: { kind: "text", value } }];
const init = (definition: Definition) => client.apply({
  ...client.init({ ctx }), ctx, baseTx: "0", edits: [{ op: "setDefinition", definition }],
}).state;
const start = (state: Snapshot, payload: Payload = [], runId = "job") =>
  client.startRun({ state, ctx, baseTx: state.tx, runId, atUtc: 10, payload });
const finish = (state: Snapshot, commandId: string, output: Payload = [], atUtc = 20) =>
  client.advance({ state, ctx, baseTx: state.tx, runId: "job", result: { commandId, output, atUtc, ok: true } });

const split: Definition = {
  name: "parallel", version: 3,
  nodes: [
    { id: "in", kind: "trigger" }, { id: "fork", kind: "fan_out" },
    { id: "a", kind: "action", target: "account" }, { id: "b", kind: "action", target: "billing" },
    { id: "both", kind: "join" }, { id: "out", kind: "sink" },
  ],
  edges: [
    { from: "in", to: "fork" }, { from: "fork", to: "b" }, { from: "fork", to: "a" },
    { from: "b", to: "both", input: 1 }, { from: "a", to: "both" }, { from: "both", to: "out" },
  ],
};
const routed: Definition = {
  name: "routing", version: 1,
  nodes: [
    { id: "in", kind: "trigger" },
    { id: "map", kind: "transform", mappings: [
      { key: "amount", source: "total" }, { key: "ref", source: "name", prefix: "For ", suffix: "." },
    ] },
    { id: "large", kind: "branch", rules: [
      { field: "amount", op: "gt", value: { kind: "i64Decimal", value: "9007199254740992" }, port: "yes" },
    ] },
    { id: "review", kind: "action", target: "review" },
    { id: "publish", kind: "action", target: "publish" },
    { id: "out", kind: "join" },
  ],
  edges: [
    { from: "in", to: "map" }, { from: "map", to: "large" },
    { from: "large", to: "review", port: "yes" }, { from: "large", to: "publish", port: "default" },
    { from: "review", to: "out" }, { from: "publish", to: "out" },
  ],
};
const order = (value: string): Payload => [
  { key: "total", value: { kind: "i64Decimal", value } }, ...text("name", "Kai"), ...text("other", "ignore"),
];

describe("deterministic dataflow", () => {
  it("preserves interleaved command order across runs in speculative batches", () => {
    const state = init({
      name: "interleaved", version: 1,
      nodes: [{ id: "start", kind: "trigger" }, { id: "wait", kind: "delay", delayMs: 5 },
        { id: "notify", kind: "action", target: "orders" }],
      edges: [{ from: "start", to: "wait" }, { from: "wait", to: "notify" }],
    });
    const plan = client.preview({ state, ctx, edits: [
      { op: "startRun", runId: "one", atUtc: 0, payload: [] },
      { op: "startRun", runId: "two", atUtc: 1, payload: [] },
      { op: "advance", runId: "two", result: { commandId: "two/wait/1/delay", ok: true, atUtc: 6 } },
      { op: "advance", runId: "one", result: { commandId: "one/wait/1/delay", ok: true, atUtc: 7 } },
    ] });
    expect(plan.commands.map(c => c.commandId)).toEqual([
      "one/wait/1/delay", "two/wait/1/delay", "two/notify/1/action", "one/notify/1/action",
    ]);
  });

  it("refuses invalid clocks, oversized field sets and malformed wire values without poisoning the guest", () => {
    const state = init(split);
    const before = canonical(state);
    expect(() => start(state, Array.from({ length: 65 }, (_, i) => text(`key${i}`, "v")[0]!))).toThrow(/LimitExceeded/);
    expect(() => start(state, [...text("x", "v"), ...text("x", "duplicate")])).toThrow(/InvalidRequest/);
    expect(() => start(state, [{ key: "x", value: { kind: "floatBits", value: "invalid" } }])).toThrow(/InvalidRequest/);
    expect(() => client.startRun({ state, baseTx: state.tx, ctx, runId: "job", atUtc: -1, payload: [] })).toThrow(/InvalidRequest/);
    expect(() => client.startRun({ state, baseTx: "0", ctx, runId: "job", atUtc: 10, payload: [] })).toThrow(/Conflict/);
    expect(canonical(state)).toBe(before);
    expect(start(state).commands).toHaveLength(2);
  });

  it("compares exact i64s, traces inputs and isolates downstream and active-run impact", () => {
    const first = start(init(routed), order("9007199254740993"));
    expect(first.commands).toMatchObject([{ target: "review" }]);
    const second = start(first.state, order("9007199254740992"), "small");
    const { state } = second;
    expect(second.commands).toMatchObject([{ target: "publish" }]);
    expect(client.trace({ state, target: "step/job/large" })).toMatchObject([{
      parents: ["map"], port: "yes", input: [
        { key: "amount", value: { kind: "i64Decimal", value: "9007199254740993" } }, ...text("ref", "For Kai."),
      ],
    }]);
    expect(client.impact({ state, target: "node/review" })).toEqual({ nodes: ["out"], sinks: ["out"], activeRuns: ["job"] });
    expect(client.impact({ state, target: "field/total" })).toEqual({
      nodes: ["large", "map", "out", "publish", "review"], sinks: ["out"], activeRuns: ["job", "small"],
    });
    expect(client.impact({ state, target: "field/other" })).toEqual({ nodes: [], sinks: [], activeRuns: [] });
    expect(finish(state, "job/review/1/action").runStatus).toBe("completed");
  });

  it.each([
    { prefix: "é", suffix: "" }, { prefix: "", suffix: "é" }, { prefix: "[", suffix: "]" },
  ])("keeps action success when formatting '$prefix' + ref + '$suffix' blocks the path", ({ prefix, suffix }) => {
    const waiting = start(init({
      name: "receipt", version: 1,
      nodes: [
        { id: "in", kind: "trigger" },
        { id: "charge", kind: "action", target: "billing", retry: { maxAttempts: 2, backoffMs: 10 } },
        { id: "format", kind: "transform", mappings: [{ key: "message", source: "ref", prefix, suffix }] },
        { id: "send", kind: "action", target: "notify" },
      ],
      edges: [{ from: "in", to: "charge" }, { from: "charge", to: "format" }, { from: "format", to: "send" }],
    })).state;
    const commandId = "job/charge/1/action";
    const fit = "x".repeat(4096 - Buffer.byteLength(prefix + suffix));
    expect(finish(waiting, commandId, text("ref", fit)).commands).toMatchObject([
      { nodeId: "send", payload: text("message", prefix + fit + suffix) },
    ]);
    expect(() => finish(waiting, commandId, text("ref", "x".repeat(4097)))).toThrow(/LimitExceeded/);
    const unformattable: Payload[] = [
      [{ key: "ref", value: { kind: "i64Decimal", value: "42" } }], [], text("ref", fit + "x"),
    ];
    for (const output of unformattable) {
      const { state, commands, runStatus } = finish(waiting, commandId, output);
      expect(runStatus).toBe("blocked");
      expect(commands).toEqual([]);
      expect(state.runs[0]).toMatchObject({
        results: [{ commandId, ok: true, output }], commands: [], deadLetters: [],
        steps: [
          { nodeId: "in", status: "completed" },
          { nodeId: "charge", status: "completed", attempts: 1, output },
          { nodeId: "format", status: "blocked", output: [
            { key: "message", value: { kind: "errorCode", value: "#VALUE!" } },
          ] },
          { nodeId: "send", status: "blocked" },
        ],
      });
      expect(client.audit({ state })).toMatchObject([
        { code: "Blocked", nodeId: "format", runId: "job" }, { code: "Blocked", nodeId: "send", runId: "job" },
      ]);
      expect(() => finish(state, commandId, output)).toThrow(/InvalidResult/);
    }
  });

  it("records a timer completion and preserves literal errors alongside failed text mappings", () => {
    const error = { kind: "errorCode", value: "#DIV/0!" } as const;
    const waiting = start(init({
      name: "reminder", version: 1,
      nodes: [
        { id: "in", kind: "trigger" }, { id: "wait", kind: "delay", delayMs: 10 },
        { id: "format", kind: "transform", mappings: [
          { key: "message", source: "missing", prefix: "For " }, { key: "amount", value: error, suffix: " due" },
        ] },
      ],
      edges: [{ from: "in", to: "wait" }, { from: "wait", to: "format" }],
    }));
    const { state, runStatus } = finish(waiting.state, "job/wait/1/delay");
    expect(runStatus).toBe("blocked");
    expect(state.runs[0]!.steps[1]!.status).toBe("completed");
    expect(state.runs[0]!.steps[2]!.output).toEqual([
      { key: "message", value: { kind: "errorCode", value: "#VALUE!" } }, { key: "amount", value: error },
    ]);
  });

  it("waits for all selected inputs, or freezes the first result and never reissues a command", () => {
    for (const mode of ["all", "first"] as const) {
      const graph = { ...split, nodes: split.nodes.map(node => node.id === "both" ? { ...node, mode } : node) };
      const first = start(init(graph));
      expect(first.commands.map(c => c.nodeId).sort()).toEqual(["a", "b"]);
      const partial = finish(first.state, "job/b/1/action", text("b", "earlier"));
      expect(partial.commands).toEqual([]);
      expect(partial.state.runs[0]!.steps[4]!.status).toBe(mode === "all" ? "pending" : "completed");
      const complete = finish(partial.state, "job/a/1/action", text("a", "later"));
      expect(complete.runStatus).toBe("completed");
      const joined = complete.state.runs[0]!.steps[5]!.output;
      expect(joined).toEqual([...(mode === "all" ? text("a", "later") : []), ...text("b", "earlier")]);
      expect(client.trace({ state: complete.state, target: "step/job/both" })).toHaveLength(1);
      expect(() => finish(complete.state, "job/a/1/action")).toThrow(/InvalidResult/);
    }
  });

  it("previews a complete mock plan including timers, retries and dead letters without committing", () => {
    const state = init({
      name: "retry", version: 1,
      nodes: [
        { id: "in", kind: "trigger" }, { id: "delay", kind: "delay", delayMs: 10 },
        { id: "send", kind: "action", target: "notify", retry: { maxAttempts: 2, backoffMs: 30, fallbackPort: "fallback" } },
        { id: "queue", kind: "sink" },
      ],
      edges: [{ from: "in", to: "delay" }, { from: "delay", to: "send" }, { from: "send", to: "queue", port: "fallback" }],
    });
    const before = canonical(state);
    const response = (commandId: string, atUtc: number, error?: string): Edit => ({
      op: "advance", runId: "job", result: { commandId, atUtc, ok: !error, ...(error ? { error } : {}) },
    });
    const edits: Edit[] = [
      { op: "startRun", runId: "job", atUtc: 10, payload: text("x", "input") },
      response("job/delay/1/delay", 20), response("job/send/1/action", 21, "busy"),
      response("job/send/1/retry", 51), response("job/send/2/action", 52, "offline"),
    ];
    const plan = client.preview({ state, ctx, edits });
    expect(plan.commands.map(c => [c.kind, c.wakeAtUtc])).toEqual([["delay", 20], ["action", 0], ["retry", 51], ["action", 0]]);
    expect(plan.trace.filter(event => event.error).map(event => event.error)).toEqual(["busy", "offline"]);
    expect(plan.state.runs[0]!.deadLetters).toEqual([{ nodeId: "send", atUtc: 52, attempts: 2, error: "offline" }]);
    expect(plan.audit).toMatchObject([{ code: "DeadLetter", runId: "job", nodeId: "send" }]);
    expect(plan.state.runs[0]!.steps[3]!.output).toEqual(text("x", "input"));
    expect(client.apply({ state, ctx, edits, baseTx: state.tx })).toEqual({ state: plan.state, diff: plan.diff });
    expect(canonical(state)).toBe(before);
    expect(() => client.preview({ state, ctx, edits: [edits[0]!, response("job/delay/1/delay", 19)] })).toThrow(/InvalidResult/);
    expect(() => client.preview({ state, ctx, edits: [{ op: "startRun", runId: "x", atUtc: Number.MAX_SAFE_INTEGER, payload: [] }] }))
      .toThrow(/LimitExceeded/);
  });

  it("admits auditable drafts but never starts a cycle, ambiguous join or invalid retry policy", () => {
    const state = init({
      ...routed, nodes: [...routed.nodes, { id: "orphan", kind: "action", target: "send", retry: { maxAttempts: 9, backoffMs: 1 } }],
      edges: [...routed.edges.filter(e => e.port !== "yes"), { from: "review", to: "map" }, { from: "publish", to: "map" }],
    });
    const findings = client.audit({ state });
    expect(findings).toContainEqual({ code: "Cycle", witness: ["large", "map", "publish"], nodeId: "", runId: "" });
    expect(findings.map(f => f.code)).toEqual(expect.arrayContaining([
      "Orphan", "Unreachable", "AmbiguousFanIn", "InvalidRetry", "MissingBranchPort",
    ]));
    expect(() => start(state)).toThrow(/InvalidDefinition/);
  });

  it("filters rows and refuses to publish structured errors returned by an action", () => {
    const filtered = init({ ...routed, nodes: routed.nodes.map(node => node.id !== "map" ? node : {
      ...node, rules: [{ field: "name", op: "eq", value: { kind: "text", value: "Sam" }, port: "main" }],
    }) });
    expect(start(filtered, order("1")).commands).toEqual([]);
    const state = init({ name: "publish", version: 1, nodes: [
      { id: "in", kind: "trigger" }, { id: "calculate", kind: "action", target: "math" },
      { id: "send", kind: "action", target: "send" },
    ], edges: [{ from: "in", to: "calculate" }, { from: "calculate", to: "send" }] });
    const first = start(state);
    const error = [{ key: "amount", value: { kind: "errorCode", value: "#DIV/0!" } }] as const;
    const blocked = finish(first.state, "job/calculate/1/action", error);
    expect(blocked.runStatus).toBe("blocked");
    expect(blocked.commands).toEqual([]);
    expect(blocked.state.runs[0]!.steps[1]!.output).toEqual(error);
    expect(blocked.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["step/job/calculate", "step/job/send"]);
    expect(finish(first.state, "job/calculate/1/action", text("amount", "#DIV/0!")).commands).toHaveLength(1);
    const forged = structuredClone(first.state);
    forged.runs[0]!.commands[0]!.target = "different";
    expect(() => client.validate({ state: forged })).toThrow(/InvalidSnapshot/);
  });
});
