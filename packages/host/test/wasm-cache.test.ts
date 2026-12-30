import { afterEach, expect, it, vi } from "vitest";
import { configureWasmCache, disposeWasm, run } from "../src/index.js";
import * as abi from "../src/wasm-abi.js";

const MiB = 1024 * 1024;
const defaults = { maxIdleInstances: 4, maxIdleBytes: 16 * MiB };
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
  const modules = Array.from({ length: 8 }, module);
  modules.forEach(call);
  expect(modules.slice(0, 4).map(disposeWasm)).toEqual([false, false, false, false]);
  modules.slice(4).forEach(call);
  call(modules[4]!);
  expect(load).toHaveBeenCalledTimes(8);
  configureWasmCache({ maxIdleInstances: 2 });
  expect(modules.slice(4).map(disposeWasm)).toEqual([true, false, false, true]);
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
