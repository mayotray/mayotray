import { afterEach, expect, it, vi } from "vitest";
import { canonical, HostError, loadEngine, run } from "../src/index.js";
import * as abi from "../src/wasm-abi.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const refusal = { v: 1, ok: false, code: "InvalidRequest", details: {} } as const;

function fakeEngine(kit: string, reply: unknown = refusal) {
  const wasm = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const memory = new WebAssembly.Memory({ initial: 2 });
  const info = encoder.encode(canonical({ v: 1, ok: true, value: { abi: 1, kit, schema: 1, capabilities: [], hooks: [] } }));
  const response = encoder.encode(canonical(reply));
  let ptr = 16;
  vi.spyOn(abi, "instantiateABI").mockReturnValue({
    entrypoint: "mayotray_run", memory,
    blood_alloc(size) {
      const start = ptr;
      ptr += Math.ceil(size / 16) * 16;
      return start;
    },
    blood_free(start) { ptr = start; },
    run(input, length, output, capacity) {
      const request = JSON.parse(decoder.decode(new Uint8Array(memory.buffer, input, length)));
      const bytes = request.op === "info" ? info : response;
      if (capacity >= bytes.length) new Uint8Array(memory.buffer, output, bytes.length).set(bytes);
      return bytes.length;
    },
  });
  return { wasm, engine: loadEngine(wasm) };
}

class KitError extends HostError {
  constructor(code: string, override readonly details: Record<string, unknown>) {
    super(code, details);
  }
}

function rejected(kit: string, input: object) {
  const { engine } = fakeEngine(kit);
  const reply = engine.run({ v: 1, op: "apply", ...input });
  expect(reply).toEqual(refusal);
  if (reply.ok) throw new Error("Expected refusal");
  const error = new KitError(reply.code, reply.details);
  expect(error).toBeInstanceOf(HostError);
  expect(error.code).toBe("InvalidRequest");
  return error.details;
}

afterEach(() => vi.restoreAllMocks());

it.each(["dueAtMs", "startMs", "amountMinor", "amount", "qty", "ratePpm", "seed", "interval"])(
  "points to numeric %s in the failing batch edit",
  field => {
    expect(rejected("mayotray.todos", { edits: [{ op: "add" }, { op: "add", [field]: 5 }] })).toEqual({
      path: ["edits", "1", field], expected: "decimal string", received: "number",
      hint: 'Pass a decimal string, for example "5" instead of 5.',
    });
  },
);

it("points to numeric ctx.clockMs even for a kit that uses integer timestamps elsewhere", () => {
  expect(rejected("mayotray.schedule", { ctx: { clockMs: 5 } })).toMatchObject({
    path: ["ctx", "clockMs"], expected: "decimal string", received: "number",
  });
});

it("names the replacement for the retired rate key", () => {
  expect(rejected("mayotray.rates", { edits: [{ op: "append", table: { rateMicroBps: "5" } }] })).toEqual({
    path: ["edits", "0", "table", "rateMicroBps"], expected: "ratePpm", received: "rateMicroBps",
    hint: "Use ratePpm instead of retired rateMicroBps.",
  });
});

it("points to an interval tuple without treating unrelated tuples as intervals", () => {
  expect(rejected("mayotray.schedule", { resources: [{ availability: [[0, 1000]], elsewhere: [1, 2] }] })).toEqual({
    path: ["resources", "0", "availability", "0"], expected: "{ startMs, endMs }", received: "[start, end]",
    hint: "Pass an object with startMs and endMs instead of a tuple.",
  });
  expect(rejected("mayotray.schedule", { resources: [{ availability: [{ startMs: 0, endMs: 1000 }], elsewhere: [1, 2] }] }))
    .toMatchObject({ path: [] });
});

it("names the commitments edit discriminator and handles missing discriminators", () => {
  expect(rejected("mayotray.commitments", { edits: [{ action: "commit" }, { op: "release" }] })).toEqual({
    path: ["edits", "1", "op"], expected: "action", received: "op", hint: "Use action instead of op in commitments edits.",
  });
  expect(rejected("mayotray.commitments", { edits: [{}] })).toMatchObject({
    path: ["edits", "0", "action"], expected: "action", received: "missing",
  });
  expect(rejected("mayotray.todos", { edits: [{}] })).toMatchObject({
    path: ["edits", "0", "op"], expected: "op", received: "missing",
  });
});

it("points to tools.json when no specific mistake matches", () => {
  expect(rejected("mayotray.todos", {})).toEqual({
    path: [], expected: "request matching the tool schema", received: "invalid request",
    hint: "Check the package tools.json schema for required fields and decimal-string types.",
  });
});

it("keeps hints readable without adding fields to Calendar's closed refusal details schema", () => {
  const details = rejected("mayotray.calendar", { ctx: { clockMs: 5 } });
  expect(details.path).toEqual(["ctx", "clockMs"]);
  expect(details.hint).toBe('Pass a decimal string, for example "5" instead of 5.');
  expect(JSON.stringify(details)).toBe("{}");
});

it.each([
  { ...refusal, details: { reason: "guest detail" } },
  { ...refusal, code: "InvalidContext" },
  { v: 1, ok: true, value: null },
])("leaves guest replies with details, other error codes, and successes unchanged (%j)", expected => {
  const { engine } = fakeEngine("mayotray.todos", expected);
  const reply = engine.run({ v: 1, op: "apply", ctx: { clockMs: 5 } });
  expect(reply).toEqual(expected);
  if (!reply.ok && "details" in expected) expect(new HostError(reply.code, reply.details).details).toEqual(expected.details);
});

it("keeps run() ABI bytes unchanged", () => {
  const { wasm } = fakeEngine("mayotray.todos");
  const bytes = encoder.encode(canonical({ v: 1, op: "apply", ctx: { clockMs: 5 } }));
  expect(run(wasm, bytes)).toEqual(encoder.encode(canonical(refusal)));
});
