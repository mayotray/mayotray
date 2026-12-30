import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule } from "node:vm";

const cwd = mkdtempSync(join(tmpdir(), "mayotray-packed-reconcile-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
try {
  assert.match(process.version, /^v24\./);
  assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["@mayotray/host", "@mayotray/reconcile"]) {
    execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", cwd], { stdio: "inherit" });
  }
  const packages = readdirSync(cwd).filter(file => file.endsWith(".tgz"));
  assert.equal(packages.length, 2);
  execFileSync("npm", ["install", "--offline", "--cache", join(cwd, "empty-cache"), "--ignore-scripts",
    "--no-fund", "--no-audit", "--no-update-notifier", ...packages.map(file => `./${file}`)], { cwd, stdio: "inherit" });
  for (const file of ["statement.mjs", "run-packed.mjs", "interchange.mjs"]) {
    copyFileSync(new URL(`../test/${file}`, import.meta.url), join(cwd, file));
  }
  const node = execFileSync(process.execPath, ["run-packed.mjs"], { cwd });
  const optimized = execFileSync(process.execPath, ["--no-liftoff", "--no-wasm-lazy-compilation", "run-packed.mjs"], { cwd });
  assert.deepEqual(optimized, node, "Eager optimizing compilation changed the statement");
  assert.deepEqual(execFileSync(bun, ["run-packed.mjs"], { cwd }), node, "Bun statement differs from Node");

  execFileSync(bun, ["build", "statement.mjs", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd, stdio: "inherit" });
  const url = pathToFileURL(join(cwd, "browser.mjs"));
  const code = readFileSync(url, "utf8");
  assert.doesNotMatch(code, /["']node:/);
  const bundle = new SourceTextModule(code, {
    context: createContext({ TextEncoder, TextDecoder, URL, atob, btoa, crypto }),
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  await bundle.evaluate();
  const wasm = readFileSync(join(cwd, "node_modules/@mayotray/reconcile/dist/wasm/reconcile.wasm"));
  assert.deepEqual(Buffer.from(await bundle.namespace.publish(wasm)), node, "Browser statement differs from Node");
  console.log("Offline tarballs: identical statement bytes and SHA-256 on Node 24, Bun 1.4 and a browser bundle.");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
