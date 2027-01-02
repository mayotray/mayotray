import { execFileSync } from "node:child_process";
import { createHash, hash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { verifyWasm, withWasmWorkspace } from "./build-wasm-shared.mjs";
import { toolchain } from "./wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const output = resolve(process.argv[2] ?? "dist/wasm");
const cache = join(root, ".blood/csv.cache");
const lock = `${cache}.lock`;

function inputHash(cwd) {
  const inputs = createHash("sha256").update(readFileSync(import.meta.filename))
    .update(readFileSync(join(import.meta.dirname, "build-wasm-shared.mjs"))).update(toolchain.flags);
  for (const tool of ["blood", "wasm-ld"]) inputs.update(execFileSync(tool, ["--version"], { cwd }));
  const files = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter(file => file.isFile())
    .map(file => relative(cwd, join(file.parentPath, file.name))).sort();
  for (const file of files) {
    inputs.update(file).update("\0").update(hash("sha256", readFileSync(join(cwd, file))));
  }
  return inputs;
}

function discardLock(owners) {
  for (const name of owners) rmSync(join(lock, name), { recursive: true, force: true });
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

async function claimCache() {
  if (process.env.BLOOD_DB) return undefined;
  mkdirSync(dirname(lock), { recursive: true });
  const candidate = mkdtempSync(`${lock}-`);
  const owner = basename(candidate);
  try {
    writeFileSync(join(candidate, owner), "");
    while (true) {
      try {
        renameSync(candidate, lock);
        return owner;
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
      }
      let owners;
      try {
        owners = readdirSync(lock);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const existing = statSync(lock, { throwIfNoEntry: false });
      if (existing && Date.now() - existing.mtimeMs > 120_000) {
        discardLock(owners);
        continue;
      }
      await setTimeout(100);
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
}

await withWasmWorkspace(["mayotray.csv_wasm"], async ({ cwd, blood, compile, copyNotices }) => {
  let lockOwner;
  let staged;
  try {
    lockOwner = await claimCache();
    const inputs = lockOwner && inputHash(cwd);
    const cached = lockOwner && existsSync(cache) ? readFileSync(cache) : undefined;
    const hit = cached && inputs.copy().update(cached.subarray(32)).digest().equals(cached.subarray(0, 32));
    if (!hit) await blood("pkg", "fetch");
    const bytes = hit ? cached.subarray(32) : await compile("mayotray.csv_wasm");
    if (hit) verifyWasm(bytes);
    if (lockOwner && !hit && existsSync(join(lock, lockOwner))) {
      staged = `${cache}.${lockOwner}`;
      writeFileSync(staged, Buffer.concat([inputs.update(bytes).digest(), bytes]));
      renameSync(staged, cache);
    }
    mkdirSync(output, { recursive: true });
    copyNotices(output);
    writeFileSync(join(output, "csv.wasm"), bytes);
    console.log(`csv.wasm: ${bytes.length} bytes; zero imports, six exports${hit ? "; cache hit" : ""}`);
  } finally {
    if (staged) rmSync(staged, { force: true });
    if (lockOwner) discardLock([lockOwner]);
  }
});
