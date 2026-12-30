import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-commitments-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const packages = ["host", "ledger", "commitments"];

try {
  assert.match(process.version, /^v24\./);
  assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of packages) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", dir], { cwd: root, stdio: "inherit" });
  }
  const tarballs = readdirSync(dir).filter(name => name.endsWith(".tgz")).sort();
  assert.equal(tarballs.length, packages.length);
  execFileSync("npm", ["install", "--offline", "--cache", join(dir, "empty-cache"), "--ignore-scripts", "--no-fund",
    "--no-audit", "--no-update-notifier", ...tarballs.map(path => `./${path}`)], { cwd: dir, stdio: "inherit" });
  const installed = name => join(dir, "node_modules", "@mayotray", name);
  for (const file of ["README.md", "LICENSE", "dist/index.d.ts", "dist/node.d.ts", "dist/ubl.d.ts", "dist/ubl.js",
    "dist/wasm/commitments.wasm"]) {
    assert.ok(existsSync(join(installed("commitments"), file)), `Commitments tarball omitted ${file}`);
  }
  for (const fixture of ["purchase.ts", "run-packed.mjs"]) {
    cpSync(resolve(import.meta.dirname, "../test", fixture), join(dir, fixture));
  }
  const options = { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 };
  const nodeResult = execFileSync(process.execPath, ["run-packed.mjs"], options);
  const bunResult = execFileSync(bun, ["run-packed.mjs"], options);
  assert.ok(nodeResult.length > 0);
  assert.equal(JSON.parse(nodeResult).current.closed, true);
  assert.equal(JSON.parse(nodeResult).standing.unheldMinor, "1900");
  const { ubl } = JSON.parse(nodeResult);
  assert.equal(ubl.positions.closed, true);
  assert.equal(ubl.history[1].remainingMinor, "5225");
  assert.equal(ubl.xml.length, 4);
  assert.deepEqual(bunResult, nodeResult, "positions, holds and movements must match across runtimes");
  console.log(`Three tarballs installed offline; ${nodeResult.length} identical bytes on Node 24 and Bun 1.4.`);

  execFileSync(bun, ["build", "purchase.ts", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const url = pathToFileURL(join(dir, "browser.mjs"));
  const code = readFileSync(url, "utf8");
  assert.doesNotMatch(code, /\bnode:/);
  const bundle = new SourceTextModule(code, {
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const commitments = new Uint8Array(readFileSync(join(installed("commitments"), "dist/wasm/commitments.wasm")));
  const ledger = new Uint8Array(readFileSync(join(installed("ledger"), "dist/wasm/ledger.wasm")));
  const nodeGlobals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = nodeGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const key of nodeGlobals) assert.ok(Reflect.deleteProperty(globalThis, key), `Could not hide ${key}`);
    await bundle.evaluate();
    assert.equal(JSON.stringify(await bundle.namespace.purchase(commitments, ledger)), nodeResult.toString());
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  console.log("Packed browser positions, holds, movements and UBL lifecycle match without Node globals or imports.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
