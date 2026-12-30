import { HostError, sha256 } from "./integrity.js";
import { checkMemorySection, EngineError, instantiateABI } from "./wasm-abi.js";

type Build = { digest: Promise<string>; readBytes?: () => BufferSource | Promise<BufferSource> };
const builds = new WeakMap<WebAssembly.Module, Build>();
let observing: Set<WebAssembly.Module> | undefined;

function copyBytes(source: BufferSource) {
  try {
    if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
    return new Uint8Array(ArrayBuffer.prototype.slice.call(source, 0));
  } catch (cause) {
    const hint = "Pass a Uint8Array or ArrayBuffer, or supply a WebAssembly.Module to loadEngine." +
      (source instanceof URL ? " For a URL, use await (await fetch(url)).arrayBuffer()." : "");
    const error = new HostError("InvalidWasmSource", { hint }, { cause });
    error.message += `: ${hint}`;
    throw error;
  }
}

export function compileBuild(source: BufferSource): WebAssembly.Module {
  const bytes = copyBytes(source);
  checkMemorySection(bytes);
  const module = new WebAssembly.Module(bytes);
  builds.set(module, { digest: sha256(bytes), readBytes: () => bytes });
  return module;
}

export function resolveBuild(source: BufferSource | WebAssembly.Module): WebAssembly.Module {
  return source instanceof WebAssembly.Module ? source : compileBuild(source);
}

export async function registerPrebuiltModule(module: WebAssembly.Module, {
  digest, readBytes,
}: { digest: string; readBytes?: () => BufferSource | Promise<BufferSource> }): Promise<WebAssembly.Module> {
  if (typeof digest !== "string" || digest.length !== 64 || /[^a-f0-9]/.test(digest)) {
    throw new HostError("InvalidBuildDigest");
  }
  if (readBytes !== undefined && typeof readBytes !== "function") throw new HostError("InvalidRequest");
  const existing = builds.get(module);
  if (existing) {
    if (await existing.digest !== digest) throw new HostError("BuildMismatch");
    if (readBytes) existing.readBytes ??= readBytes;
    return module;
  }
  try {
    instantiateABI(module, undefined, true, true);
  } catch {
    throw new EngineError("EngineProtocol");
  }
  builds.set(module, { digest: Promise.resolve(digest), ...(readBytes && { readBytes }) });
  return module;
}

export async function archiveBuildBytes(build: Build, digest: string) {
  if (!build.readBytes) throw new HostError("BuildUnavailable");
  let bytes;
  try {
    bytes = copyBytes(await build.readBytes());
  } catch (cause) {
    throw new HostError("BuildUnavailable", {}, { cause });
  }
  if (await sha256(bytes) !== digest) throw new HostError("BuildMismatch");
  return bytes;
}

export async function buildDigest(module: WebAssembly.Module) {
  const build = builds.get(module);
  if (!build) throw new HostError("BuildUnavailable");
  return build.digest;
}

export function observe(module: WebAssembly.Module) {
  observing?.add(module);
}

export function capture<T>(call: () => T) {
  const previous = observing;
  const modules = observing = new Set<WebAssembly.Module>();
  try {
    const result = call();
    if (modules.size > 1) throw new HostError("AmbiguousBuild");
    const [module] = modules;
    return { result, build: module && builds.get(module) };
  } finally {
    observing = previous;
  }
}
