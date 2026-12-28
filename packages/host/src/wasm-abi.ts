export class EngineError extends Error {
  readonly code: "EngineProtocol" | "ResourceExhausted" | "EngineTrap";

  constructor(code: EngineError["code"], readonly details: Record<string, unknown> = {}) {
    super(code);
    this.name = "EngineError";
    this.code = code;
  }
}

const discoverableEntrypoints = ["mayotray_run", "mayotray_sheet_run", "mayotray_link_run"] as const;
export const xlsxEntrypoint = "mayotray_sheet_xlsx_run";
export const entrypoints = [...discoverableEntrypoints, xlsxEntrypoint] as const;
export type Entrypoint = typeof entrypoints[number];
type GuestRun = (input: number, length: number, output: number, capacity: number) => number;
type GuestExports = {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  __wasm_call_ctors?(): void;
  __blood_last_trap_ptr?(): number;
};
export type Guest = GuestExports & { entrypoint: Entrypoint; run: GuestRun };

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

const header = [0, 97, 115, 109, 1, 0, 0, 0];

export function checkMemorySection(bytes: Uint8Array) {
  let at = header.length;
  function u32(end: number): number {
    let result = 0;
    for (let shift = 0; shift <= 28 && at < end; shift += 7) {
      const byte = bytes[at++]!;
      if (shift === 28 && byte > 0x0f) break;
      result += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return result;
    }
    throw new EngineError("EngineProtocol");
  }
  while (at < bytes.length) {
    const id = bytes[at++];
    const size = u32(bytes.length);
    const end = at + size;
    check(end <= bytes.length);
    if (id === 5) {
      const count = u32(end);
      for (let i = 0; i < count; i++) {
        const flags = u32(end);
        if (flags & 0x04) throw new EngineError("EngineProtocol", { expected: "wasm32 memory", actual: "memory64" });
        u32(end);
        if (flags & 0x01) u32(end);
        if (flags & 0x08) u32(end);
      }
      return;
    }
    at = end;
  }
}

let addressAwareGrow: boolean | undefined;
let memory32Import: WebAssembly.Module | undefined;

function supportsAddressAwareGrow() {
  try {
    const memory: WebAssembly.Memory = Reflect.construct(WebAssembly.Memory, [{ initial: 0n, maximum: 0n, address: "i64" }]);
    return Reflect.apply(memory.grow, memory, [0n]) === 0n;
  } catch {
    return false;
  }
}

function checkMemory(memory: WebAssembly.Memory) {
  check(memory.buffer instanceof ArrayBuffer);
  try {
    if (addressAwareGrow ??= supportsAddressAwareGrow()) {
      check(typeof memory.grow(0) === "number");
    } else {
      memory32Import ??= new WebAssembly.Module(Uint8Array.of(...header, 2, 8, 1, 1, 109, 1, 109, 2, 0, 0));
      new WebAssembly.Instance(memory32Import, { m: { m: memory } });
    }
  } catch {
    throw new EngineError("EngineProtocol");
  }
}

export function checkModuleExports(
  module: WebAssembly.Module, requested?: Entrypoint, discoverLegacy = false, strict = false,
): Entrypoint {
  check(WebAssembly.Module.imports(module).length === 0);
  const exports = WebAssembly.Module.exports(module);
  const entrypoint = requested ?? discoverableEntrypoints.find(candidate =>
    (candidate === "mayotray_run" || discoverLegacy) && exports.some(({ name }) => name === candidate)) ?? "mayotray_sheet_run";
  if (strict) check(exports.length === 6);
  const required = new Set(["memory", "blood_alloc", "blood_free", entrypoint]);
  for (const { name, kind } of exports) {
    check(kind === (name === "memory" ? "memory" : "function"));
    check(required.delete(name) || name === "__wasm_call_ctors" || name === "__blood_last_trap_ptr");
  }
  check(required.size === 0);
  return entrypoint;
}

export function instantiateABI(
  module: WebAssembly.Module, requested?: Entrypoint, discoverLegacy = false, strict = false,
): Guest {
  const entrypoint = checkModuleExports(module, requested, discoverLegacy, strict);
  const guest = new WebAssembly.Instance(module).exports as GuestExports & Record<Entrypoint, GuestRun>;
  const run = guest[entrypoint];
  checkMemory(guest.memory);
  check(guest.blood_alloc.length === 2 && guest.blood_free.length === 2 && run.length === 4);
  if (guest.__blood_last_trap_ptr) check(guest.__blood_last_trap_ptr.length === 0);
  if (guest.__wasm_call_ctors) check(guest.__wasm_call_ctors.length === 0);
  const { memory, blood_alloc, blood_free, __wasm_call_ctors } = guest;
  return { entrypoint, run, memory, blood_alloc, blood_free, ...(__wasm_call_ctors && { __wasm_call_ctors }) };
}
