import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { expectedPaths, toolchain } from "./wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const directory = id => join("blood", id.replaceAll(".", "_"));

function closure(ids) {
  const found = new Set();
  function visit(id) {
    if (found.has(id)) return;
    found.add(id);
    const manifest = readFileSync(join(root, directory(id), "package.blood"), "utf8");
    for (const [, dependency] of manifest.matchAll(/\bDep\s*\{\s*name\s*:\s*"(mayotray\.[^"]+)"/g)) visit(dependency);
  }
  ids.forEach(visit);
  return found;
}

export function outputDirectory(kit, [output, ...extra] = process.argv.slice(2)) {
  assert(!extra.length && !output?.startsWith("-") && (output || kit),
    `usage: node <builder> ${kit ? "[output-dir]" : "<output-dir>"}`);
  return output ? resolve(output) : join(root, "packages", kit, "dist/wasm");
}

export function verifyWasm(bytes, entrypoint = "mayotray_run") {
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const exports = WebAssembly.Module.exports(module);
  assert.equal(exports.length, 6);
  assert.deepEqual(Object.fromEntries(exports.map(({ name, kind }) => [name, kind])), {
    __wasm_call_ctors: "function",
    __blood_last_trap_ptr: "function",
    memory: "memory",
    blood_alloc: "function",
    blood_free: "function",
    [entrypoint]: "function",
  });
}

export const brotliSize = bytes => brotliCompressSync(bytes, {
  params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24 },
}).length;

export async function withWasmWorkspace(packages, build) {
  const version = execFileSync("blood", ["--version"], { cwd: root, encoding: "utf8" }).trim();
  assert.equal(version.split(" ")[1], toolchain.blood, `Expected Blood ${toolchain.blood}, found ${version}`);
  const cwd = mkdtempSync(join(tmpdir(), "mayotray-wasm-"));
  async function blood(...args) {
    const child = spawn("blood", args, { cwd, stdio: "inherit", timeout: 600_000 });
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, `blood ${args.join(" ")} failed (${signal ?? code})`);
  }
  async function compile(id, entrypoint) {
    const manifest = join(cwd, directory(id), "package.blood");
    const text = readFileSync(manifest, "utf8");
    assert.equal(text.split("ffi: Ffi {").length, 2);
    assert(!text.includes("--export-memory"));
    writeFileSync(manifest, text.replace("ffi: Ffi {", 'ffi: Ffi {\n        common: Link { ld_flags: ["--export-memory"] }\n'));
    const artifact = join(cwd, `${id}.wasm`);
    await blood("build", id, ...toolchain.flags.split(" "), "-o", artifact);
    const bytes = readFileSync(artifact);
    verifyWasm(bytes, entrypoint);
    return bytes;
  }
  try {
    for (const name of ["workspace.blood", "package.lock", "LICENSE"]) cpSync(join(root, name), join(cwd, name));
    for (const id of closure(packages)) cpSync(join(root, directory(id)), join(cwd, directory(id)), { recursive: true });
    return await build({ cwd, blood, compile });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function buildWasm({ kit, artifacts, entrypoint, brotli = false }) {
  if (kit) for (const filename of Object.keys(artifacts)) {
    assert(expectedPaths.includes(`packages/${kit}/dist/wasm/${filename}`),
      `Register ${kit}/${filename} in the Wasm manifest before building`);
  }
  const output = outputDirectory(kit);
  mkdirSync(output, { recursive: true });
  cpSync(join(root, "blood/NOTICE-runtime"), join(output, "NOTICE-runtime"));
  await withWasmWorkspace(Object.values(artifacts), async ({ blood, compile }) => {
    await blood("pkg", "fetch");
    for (const [filename, id] of Object.entries(artifacts)) {
      const bytes = await compile(id, entrypoint);
      writeFileSync(join(output, filename), bytes);
      const compressed = brotli ? `; ${brotliSize(bytes)} Brotli q11 lgwin24` : "";
      console.log(`${filename}: ${bytes.length} bytes${compressed}; zero imports; six exports`);
    }
  });
}
