import { afterEach, expect, it, vi } from "vitest";
import { canonical, configureWasmCache, disposeWasm, loadEngine, run, runReply } from "../src/index.js";
import * as abi from "../src/wasm-abi.js";

const MiB = 1024 * 1024;
const defaults = { maxIdleInstances: 16, maxIdleBytes: 16 * MiB };
const reply = new TextEncoder().encode('{"ok":true,"v":1,"value":null}');
const module = () => new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const call = (wasm: WebAssembly.Module) => run(wasm, Uint8Array.of(1));

function guest(sizeMiB: number): abi.Guest {
  const memory = new WebAssembly.Memory({ initial: sizeMiB * 16 });
  return {
    entrypoint: "mayotray_run",
    memory,
    blood_alloc: size => size === 1 ? 16 : 32,
    blood_free() {},
    run(_input, _length, output) {
      new Uint8Array(memory.buffer, output, reply.length).set(reply);
      return reply.length;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  configureWasmCache({ maxIdleInstances: 0 });
  configureWasmCache(defaults);
});

it("never frees or reuses a cached guest after a trap", () => {
  const wasm = module();
  const first = guest(1);
  const load = vi.spyOn(abi, "instantiateABI").mockReturnValueOnce(first).mockReturnValue(guest(1));
  expect(call(wasm)).toEqual(reply);
  const free = vi.spyOn(first, "blood_free");
  vi.spyOn(first, "run").mockImplementation(() => { throw new WebAssembly.RuntimeError("retired"); });
  expect(() => call(wasm)).toThrow(new abi.EngineError("EngineTrap"));
  expect(free).not.toHaveBeenCalled();
  expect(call(wasm)).toEqual(reply);
  expect(load).toHaveBeenCalledTimes(2);
});

it("retains a guest that grows past the default budget, evicting every older guest", () => {
  expect(configureWasmCache()).toEqual(defaults);
  const growing = guest(2);
  const load = vi.spyOn(abi, "instantiateABI").mockImplementation(() => guest(2)).mockReturnValueOnce(growing);
  const [a, b, c] = [module(), module(), module()];
  call(a);
  call(b);
  call(c);
  growing.memory.grow((19.25 - 2) * 16);
  for (let i = 0; i < 100; i++) expect(call(a)).toEqual(reply);
  expect(load).toHaveBeenCalledTimes(3);
  expect(disposeWasm(b)).toBe(false);
  expect(disposeWasm(c)).toBe(false);
  expect(disposeWasm(a)).toBe(true);
  expect(disposeWasm(a)).toBe(false);
  call(a);
  expect(load).toHaveBeenCalledTimes(4);
});

it("keeps two large guests warm and trims the oldest immediately when the byte budget falls", () => {
  const a = module();
  const b = module();
  const load = vi.spyOn(abi, "instantiateABI").mockImplementation(wasm => guest(wasm === a ? 19 : 39));
  expect(configureWasmCache({ maxIdleBytes: 64 * MiB })).toEqual({ ...defaults, maxIdleBytes: 64 * MiB });
  for (let i = 0; i < 10; i++) {
    call(a);
    call(b);
  }
  configureWasmCache({ maxIdleBytes: 58 * MiB });
  call(a);
  expect(load).toHaveBeenCalledTimes(2);
  configureWasmCache({ maxIdleBytes: 16 * MiB });
  expect(disposeWasm(b)).toBe(false);
  expect(disposeWasm(a)).toBe(true);
});

it("enforces the default count, refreshes recency and applies a lower count immediately", () => {
  const load = vi.spyOn(abi, "instantiateABI").mockImplementation(() => guest(2));
  configureWasmCache({ maxIdleBytes: 64 * MiB });
  const modules = Array.from({ length: 20 }, module);
  modules.forEach(call);
  expect(modules.slice(0, 4).map(disposeWasm)).toEqual([false, false, false, false]);
  for (let i = 0; i < 30; i++) modules.slice(4).forEach(call);
  call(modules[4]!);
  expect(load).toHaveBeenCalledTimes(20);
  configureWasmCache({ maxIdleInstances: 2 });
  expect(modules.slice(4).map(disposeWasm)).toEqual([true, ...Array(14).fill(false), true]);
});

it("learns large reply capacities per module and op without overriding explicit ABI probes", () => {
  const encode = (value: unknown) => new TextEncoder().encode(canonical(value));
  const info = encode({ v: 1, ok: true, value: { abi: 1, kit: "mayotray.test", schema: 1, capabilities: [], hooks: [] } });
  const value = "x".repeat(150_000);
  const large = encode({ v: 1, ok: true, value });
  const capacities: number[] = [];
  vi.spyOn(abi, "instantiateABI").mockImplementation(() => {
    const memory = new WebAssembly.Memory({ initial: 16 });
    let next = 16;
    return {
      entrypoint: "mayotray_run", memory,
      blood_alloc(size) {
        const ptr = next;
        next += Math.ceil(size / 16) * 16;
        return ptr;
      },
      blood_free(ptr) { next = ptr; },
      run(input, length, output, capacity) {
        const { op } = JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, input, length)));
        const bytes = op === "info" ? info : large;
        if (op !== "info") capacities.push(capacity);
        if (capacity >= bytes.length) new Uint8Array(memory.buffer, output, bytes.length).set(bytes);
        return bytes.length;
      },
    };
  });
  const wasm = module();
  const engine = loadEngine(wasm);
  const request = { v: 1, op: "quote" };
  expect(engine.run(request)).toEqual({ v: 1, ok: true, value });
  expect(capacities.splice(0)).toEqual([65536, large.length]);
  for (let i = 0; i < 15; i++) expect(engine.run(request)).toEqual({ v: 1, ok: true, value });
  expect(capacities.splice(0)).toEqual(Array(15).fill(large.length));
  disposeWasm(wasm);
  expect(run(wasm, encode(request))).toEqual(large);
  expect(capacities.splice(0)).toEqual([large.length]);
  engine.run(request, { initialOutputCapacity: 1 });
  expect(capacities.splice(0)).toEqual([1, large.length]);
  engine.run({ ...request, op: "apply" });
  loadEngine(module()).run(request);
  expect(capacities.splice(0)).toEqual([65536, large.length, 65536, large.length]);
  for (let i = 0; i < 31; i++) engine.run({ ...request, op: `other${i}` });
  capacities.length = 0;
  engine.run({ ...request, op: "apply" });
  engine.run(request);
  expect(capacities).toEqual([large.length, 65536, large.length]);
});

it("keeps only the newest guest at zero bytes and disables retention at zero instances", () => {
  const load = vi.spyOn(abi, "instantiateABI").mockImplementation(() => guest(2));
  const a = module();
  const b = module();
  configureWasmCache({ maxIdleBytes: 0 });
  call(a);
  call(b);
  call(b);
  expect(load).toHaveBeenCalledTimes(2);
  expect(disposeWasm(a)).toBe(false);
  expect(configureWasmCache({ maxIdleInstances: 0 })).toEqual({ maxIdleInstances: 0, maxIdleBytes: 0 });
  expect(disposeWasm(b)).toBe(false);
  call(b);
  call(b);
  expect(load).toHaveBeenCalledTimes(4);
  expect(disposeWasm(b)).toBe(false);
  configureWasmCache({ maxIdleInstances: 1 });
  call(b);
  expect(disposeWasm(b)).toBe(true);
});

it("uses the known operation without parsing the request and still validates the parsed reply", () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const bytes = canonical({ v: 1, op: "apply", state: { data: "x".repeat(10_000) } });
  const memory = new WebAssembly.Memory({ initial: 4 });
  const large = { v: 1, ok: true, value: "y".repeat(80_000) };
  let response = encode(canonical(large));
  const capacities: number[] = [];
  let next = 16;
  vi.spyOn(abi, "instantiateABI").mockReturnValue({
    entrypoint: "mayotray_run", memory,
    blood_alloc(size) {
      const ptr = next;
      next += Math.ceil(size / 16) * 16;
      return ptr;
    },
    blood_free(ptr) { next = ptr; },
    run(_input, _length, output, capacity) {
      capacities.push(capacity);
      if (capacity >= response.length) new Uint8Array(memory.buffer, output, response.length).set(response);
      return response.length;
    },
  });
  const parse = vi.spyOn(JSON, "parse");
  const wasm = module();
  const invoke = () => runReply(wasm, encode(bytes), { operationHint: "apply" });
  expect(invoke()).toEqual(large);
  expect(invoke()).toEqual(large);
  expect(capacities).toEqual([65536, response.length, response.length]);
  expect(parse.mock.calls.filter(([text]) => text === bytes)).toEqual([]);
  expect(parse.mock.calls.filter(([text]) => text === canonical(large))).toHaveLength(2);
  response = encode('{"code":"InvalidRequest","details":{},"ok":false,"v":1}');
  expect(invoke()).toEqual({ code: "InvalidRequest", details: {}, ok: false, v: 1 });
  response = encode('{"v":1,"ok":true,"value":null}');
  expect(invoke).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
});

it("rejects invalid updates without changing policy or evicting cached guests", () => {
  vi.spyOn(abi, "instantiateABI").mockImplementation(() => guest(2));
  const wasm = module();
  call(wasm);
  const policy = configureWasmCache({ maxIdleBytes: 128 * MiB });
  expect(Object.isFrozen(policy)).toBe(true);
  for (const invalid of [-1, 0.5, NaN, Infinity, 2 ** 53]) {
    expect(() => configureWasmCache({ maxIdleInstances: invalid })).toThrow(RangeError);
    expect(() => configureWasmCache({ maxIdleInstances: 0, maxIdleBytes: invalid })).toThrow(RangeError);
  }
  const getter = vi.fn(() => 0);
  for (const invalid of [
    null, [], "4", { maxIdleBytes: "1" }, { maxIdleInstance: 0 }, Object.create({ maxIdleInstances: 0 }),
    Object.defineProperty({}, "maxIdleBytes", { enumerable: true, get: getter }),
  ]) {
    expect(() => configureWasmCache(invalid)).toThrow();
  }
  expect(getter).not.toHaveBeenCalled();
  expect(configureWasmCache()).toEqual({ ...defaults, maxIdleBytes: 128 * MiB });
  expect(disposeWasm(wasm)).toBe(true);
});
