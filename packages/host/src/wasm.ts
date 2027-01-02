import { canonical, parseCanonical } from "./canonical.js";
import { observe, resolveBuild } from "./build.js";
import { recordInvalidRequest } from "./diagnostics.js";
import { check, checkModuleExports, EngineError, entrypoints, instantiateABI, xlsxEntrypoint } from "./wasm-abi.js";
import type { Entrypoint, Guest } from "./wasm-abi.js";

export { EngineError } from "./wasm-abi.js";
export type { Entrypoint } from "./wasm-abi.js";

const frameLimit = 8 * 1024 * 1024;
const minOutputCapacity = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export type RunOptions = { initialOutputCapacity?: number; entrypoint?: Entrypoint };
export type WasmCachePolicy = Readonly<{ maxIdleInstances: number; maxIdleBytes: number }>;
export type EngineReply =
  | { v: 1; ok: true; value: unknown }
  | { v: 1; ok: false; code: string; details: Record<string, unknown> };
type ReplyFrame = { bytes: Uint8Array; reply: EngineReply; entrypoint: Entrypoint };
type IdleSlot = { instance: WeakMap<WebAssembly.Module, Guest>; bytes: number };
const idle: IdleSlot[] = [];
const running = new WeakSet<WebAssembly.Module>();
const outputHints = new WeakMap<WebAssembly.Module, Map<string, number>>();
const maxOutputHints = 32;
let cachePolicy: WasmCachePolicy = Object.freeze({ maxIdleInstances: 16, maxIdleBytes: 16 * 1024 * 1024 });

function trimIdle() {
  const { maxIdleInstances, maxIdleBytes } = cachePolicy;
  let total = 0;
  for (const slot of idle) total += slot.bytes;
  while (idle.length > maxIdleInstances || (idle.length > 1 && total > maxIdleBytes)) {
    total -= idle.shift()!.bytes;
  }
}

export function configureWasmCache(options?: Partial<WasmCachePolicy>): WasmCachePolicy {
  if (options === undefined) return cachePolicy;
  const prototype = record(options) ? Object.getPrototypeOf(options) : undefined;
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Expected a Wasm cache policy object");
  const next = { ...cachePolicy };
  for (const key of Reflect.ownKeys(options)) {
    if (key !== "maxIdleInstances" && key !== "maxIdleBytes") throw new TypeError(`Unknown Wasm cache option: ${String(key)}`);
    const field = Object.getOwnPropertyDescriptor(options, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value") || !Number.isSafeInteger(field.value) || field.value < 0) {
      throw new RangeError(`${key} must be a nonnegative safe integer`);
    }
    next[key] = field.value;
  }
  cachePolicy = Object.freeze(next);
  trimIdle();
  return cachePolicy;
}

export function disposeWasm(module: WebAssembly.Module): boolean {
  const index = idle.findIndex(slot => slot.instance.has(module));
  if (index < 0) return false;
  idle.splice(index, 1);
  return true;
}

function retain(module: WebAssembly.Module, guest: Guest, slot: IdleSlot | undefined) {
  if (cachePolicy.maxIdleInstances === 0) return;
  const bytes = guest.memory.buffer.byteLength;
  idle.push({ instance: slot?.instance ?? new WeakMap([[module, guest]]), bytes });
  trimIdle();
}

export function checkEngineExports(module: WebAssembly.Module, entrypoint: Entrypoint): void {
  check(entrypoints.includes(entrypoint));
  const exported = WebAssembly.Module.exports(module).map(({ name }) => name);
  if (!exported.includes(entrypoint)) {
    throw new EngineError("EngineProtocol", { expected: entrypoint, actual: exported.filter(name => /_run$/.test(name)) });
  }
  checkModuleExports(module, entrypoint);
}

function load(module: WebAssembly.Module, requested: Entrypoint | undefined, discoverLegacy: boolean): Guest {
  const guest = instantiateABI(module, requested, discoverLegacy);
  if (guest.__wasm_call_ctors) {
    check(guest.__wasm_call_ctors() === undefined);
  }
  return guest;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validate(bytes: Uint8Array): EngineReply {
  const response = parseCanonical(decoder.decode(bytes));
  check(record(response) && response.v === 1 && typeof response.ok === "boolean");
  const fields = response.ok ? ["v", "ok", "value"] : ["v", "ok", "code", "details"];
  check(Object.keys(response).length === fields.length && fields.every(key => Object.hasOwn(response, key)));
  if (response.ok) return { v: 1, ok: true, value: response.value };
  check(typeof response.code === "string" && response.code.length > 0 && record(response.details));
  return { v: 1, ok: false, code: response.code, details: response.details };
}

function unsigned(value: number): number {
  check(typeof value === "number" && value === (value | 0));
  return value >>> 0;
}

type Block = { ptr: number; size: number };

function execute(guest: Guest, request: Uint8Array, initialOutputCapacity: number): ReplyFrame {
  function allocate(size: number): Block {
    const ptr = unsigned(guest.blood_alloc(size, 16));
    if (!ptr) throw new EngineError("ResourceExhausted");
    check(ptr % 16 === 0 && size <= guest.memory.buffer.byteLength - ptr);
    return { ptr, size };
  }

  function view(block: Block) {
    return new Uint8Array(guest.memory.buffer, block.ptr, block.size);
  }

  function free(block: Block) {
    view(block).fill(0);
    check(guest.blood_free(block.ptr, block.size) === undefined);
  }

  const input = allocate(Math.max(1, request.length));
  function invoke(output: Block) {
    check(input.ptr + input.size <= output.ptr || output.ptr + output.size <= input.ptr);
    view(input).set(request);
    view(output).fill(0xff);
    const n = unsigned(guest.run(input.ptr, request.length, output.ptr, output.size));
    check(n > 0 && n <= frameLimit);
    return n;
  }

  let output = allocate(initialOutputCapacity);
  const n = invoke(output);
  if (n > output.size) {
    check(view(output).every(byte => byte === 0xff));
    free(output);
    output = allocate(n);
    check(invoke(output) === n);
  }
  const bytes = view(output).slice(0, n);
  const reply = validate(bytes);
  free(output);
  free(input);
  return { bytes, reply, entrypoint: guest.entrypoint };
}

function operation(request: unknown): string | undefined {
  const op = record(request) ? Object.getOwnPropertyDescriptor(request, "op")?.value : undefined;
  return typeof op === "string" && op.length <= 64 && identifier(op) ? op : undefined;
}

function rawOperation(bytes: Uint8Array) {
  try {
    return operation(JSON.parse(decoder.decode(bytes)));
  } catch {
    return undefined;
  }
}

function executeWithHint(module: WebAssembly.Module, guest: Guest, request: Uint8Array,
  initialOutputCapacity: number | undefined, op: string | undefined) {
  const hints = outputHints.get(module);
  if (hints) op ??= rawOperation(request);
  const hint = (op ? hints?.get(op) : undefined) ?? minOutputCapacity;
  const capacity = initialOutputCapacity ?? Math.min(frameLimit, Math.max(hint, request.byteLength * 3));
  const result = execute(guest, request, capacity);
  if (result.bytes.byteLength <= hint) return result;
  if (!hints) op ??= rawOperation(request);
  if (!op) return result;
  const next = hints ?? new Map<string, number>();
  if (!hints) outputHints.set(module, next);
  next.set(op, result.bytes.byteLength);
  if (next.size > maxOutputHints) next.delete(next.keys().next().value!);
  return result;
}

function invoke(module: WebAssembly.Module, bytes: Uint8Array, {
  entrypoint, initialOutputCapacity,
}: RunOptions = {}, discoverLegacy = false, op?: string): ReplyFrame {
  observe(module);
  check(entrypoint === undefined || entrypoints.includes(entrypoint));
  if (initialOutputCapacity !== undefined) {
    check(Number.isInteger(initialOutputCapacity) && initialOutputCapacity > 0 && initialOutputCapacity <= frameLimit);
  }
  check(!running.has(module));
  const slot = idle.find(item => item.instance.has(module));
  const cached = slot?.instance.get(module);
  check(cached === undefined || (entrypoint === undefined
    ? cached.entrypoint !== xlsxEntrypoint && (discoverLegacy || cached.entrypoint !== "mayotray_link_run")
    : cached.entrypoint === entrypoint));
  if (slot) idle.splice(idle.indexOf(slot), 1);
  running.add(module);
  try {
    const guest = cached ?? load(module, entrypoint, discoverLegacy);
    let result: ReplyFrame;
    if (bytes.byteLength > frameLimit) {
      const reply = { v: 1, ok: false, code: "LimitExceeded", details: {} } as const;
      result = { bytes: encoder.encode(canonical(reply)), reply, entrypoint: guest.entrypoint };
    } else {
      result = executeWithHint(module, guest, new Uint8Array(bytes), initialOutputCapacity, op);
    }
    retain(module, guest, slot);
    return result;
  } catch (error) {
    if (error instanceof EngineError) throw error;
    if (error instanceof WebAssembly.RuntimeError) throw new EngineError("EngineTrap");
    if (error instanceof RangeError) throw new EngineError("ResourceExhausted");
    throw new EngineError("EngineProtocol");
  } finally {
    running.delete(module);
  }
}

export function run(module: WebAssembly.Module, bytes: Uint8Array, options?: RunOptions): Uint8Array {
  return invoke(module, bytes, options).bytes;
}

export function runReply(module: WebAssembly.Module, bytes: Uint8Array,
  options?: RunOptions & { operationHint?: string }): EngineReply {
  const hint = options?.operationHint;
  return invoke(module, bytes, options, false, identifier(hint) && hint.length <= 64 ? hint : undefined).reply;
}

export type EngineHook = Readonly<{ op: string; phase: string }>;
export type EngineInfo = Readonly<{
  abi: 1;
  kit: string;
  schema: number;
  capabilities: readonly string[];
  hooks: readonly EngineHook[];
}>;
export type LegacyEngineInfo = Readonly<{
  abi: 1;
  engine: string;
  schema: number;
  tier?: string;
  tzVersion?: string;
}>;
export type WasmEngine<I = EngineInfo | LegacyEngineInfo> = Readonly<{
  info: I;
  dispose?(): boolean;
  run<T extends { v: number; op: string }>(request: T, options?: Pick<RunOptions, "initialOutputCapacity">): EngineReply;
}>;

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z]/.test(value) && !/[^A-Za-z0-9._-]/.test(value);
}

function fields(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function engineInfo(value: unknown, entrypoint: Entrypoint): EngineInfo | LegacyEngineInfo {
  check(record(value) && value.abi === 1 && typeof value.schema === "number" &&
    Number.isInteger(value.schema) && value.schema > 0 && value.schema <= 0xffff_ffff);
  const { schema } = value;
  if (entrypoint === "mayotray_run") {
    check(fields(value, "abi", "schema", "kit", "capabilities", "hooks") && identifier(value.kit));
    const { kit, capabilities, hooks } = value;
    check(Array.isArray(capabilities) && capabilities.every(identifier) &&
      new Set(capabilities).size === capabilities.length && Array.isArray(hooks));
    const descriptors = (hooks as unknown[]).map(hook => {
      check(record(hook) && fields(hook, "op", "phase") && identifier(hook.op) && hook.op !== "info" && identifier(hook.phase));
      return Object.freeze({ op: hook.op, phase: hook.phase });
    });
    check(new Set(descriptors.map(({ op }) => op)).size === descriptors.length);
    return Object.freeze({ abi: 1, schema, kit, capabilities: Object.freeze(capabilities), hooks: Object.freeze(descriptors) });
  }
  check(typeof value.engine === "string" && value.engine.length > 0);
  const base = { abi: 1 as const, schema, engine: value.engine };
  if (entrypoint === "mayotray_sheet_run") {
    check(fields(value, "abi", "schema", "engine", "tier", "tzVersion") && typeof value.tier === "string" &&
      value.tier.length > 0 && typeof value.tzVersion === "string" && value.tzVersion.length > 0);
    return Object.freeze({ ...base, tier: value.tier, tzVersion: value.tzVersion });
  }
  check(fields(value, "abi", "schema", "engine"));
  return Object.freeze(base);
}

type WasmSource = WebAssembly.Module | BufferSource;
export function loadEngine<K extends string>(source: WasmSource, expected: { kit: K }): WasmEngine<EngineInfo & { kit: K; schema: 1 }>;
export function loadEngine<E extends string>(source: WasmSource, expected: { engine: E }): WasmEngine<LegacyEngineInfo & { engine: E; schema: 1 }>;
export function loadEngine(source: WasmSource): WasmEngine;
export function loadEngine(source: WasmSource, expected?: { kit: string } | { engine: string }): WasmEngine {
  const module = resolveBuild(source);
  const discovered = invoke(module, encoder.encode(canonical({ op: "info", v: 1 })), undefined, true, "info");
  check(discovered.reply.ok);
  const info = engineInfo(discovered.reply.value, discovered.entrypoint);
  if (expected && (info.schema !== 1 || ("kit" in expected
    ? !("kit" in info) || info.kit !== expected.kit : !("engine" in info) || info.engine !== expected.engine))) {
    throw new EngineError("EngineProtocol", {
      expected: "kit" in expected ? expected.kit : expected.engine,
      actual: "kit" in info ? info.kit : info.engine,
      ...(info.schema !== 1 && { expectedSchema: 1, actualSchema: info.schema }),
    });
  }
  return Object.freeze({
    info,
    dispose: () => disposeWasm(module),
    run(request, options) {
      const bytes = encoder.encode(canonical(request));
      const { reply } = invoke(module, bytes, {
        ...options, entrypoint: discovered.entrypoint,
      }, false, operation(request));
      if (!reply.ok && reply.code === "InvalidRequest" && Object.keys(reply.details).length === 0) {
        recordInvalidRequest(reply.details, JSON.parse(decoder.decode(bytes)), "kit" in info ? info.kit : info.engine);
      }
      return reply;
    },
  } satisfies WasmEngine);
}
