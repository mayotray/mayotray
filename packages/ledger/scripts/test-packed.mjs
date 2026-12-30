import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContext, SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-six-kit-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const packages = ["host", "ledger", "plan", "graph", "sheet", "calendar", "link"];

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
  for (const name of ["ledger", "plan", "graph"]) {
    const installed = join(dir, "node_modules/@mayotray", name);
    for (const file of ["README.md", "LICENSE", "dist/index.d.ts", "dist/node.d.ts", `dist/wasm/${name}.wasm`]) {
      assert.ok(existsSync(join(installed, file)), `${name} omitted ${file}`);
    }
  }
  for (const name of ["run-packed.mjs", "six-kit-close.ts"]) cpSync(join(root, "packages/ledger/test", name), join(dir, name));
  const stdio = { cwd: dir, maxBuffer: 16 * 1024 * 1024 };
  const nodeResult = execFileSync(process.execPath, ["run-packed.mjs"], stdio);
  const bunResult = execFileSync(bun, ["run-packed.mjs"], stdio);
  assert.ok(nodeResult.length > 0);
  assert.deepEqual(bunResult, nodeResult, "packed close transcript and complete Brain storage must match across runtimes");
  console.log(`Seven tarballs installed offline; ${nodeResult.length} identical six-kit replay bytes on Node 24 and Bun 1.4.`);

  const installed = join(dir, "node_modules/@mayotray/ledger");
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  for (const name of ["beancount", "iif"]) {
    const entry = manifest.exports[`./${name}`];
    assert.ok(existsSync(join(installed, entry.types)));
    assert.doesNotMatch(readFileSync(join(installed, entry.default), "utf8"), /["']node:/);
  }
  const fixture = "interchange-replay.ts";
  cpSync(join(root, "packages/ledger/test", fixture), join(dir, fixture));
  writeFileSync(join(dir, "interchange.mjs"), `
    import { replayInterchange } from "./${fixture}";
    import { loadLedgerWasm } from "@mayotray/ledger/node";
    process.stdout.write(JSON.stringify(replayInterchange(loadLedgerWasm())));
  `);
  const nodeBytes = execFileSync(process.execPath, ["interchange.mjs"], stdio);
  const { original, fromBeancount, fromIif } = JSON.parse(nodeBytes);
  assert.deepEqual(fromBeancount, original);
  assert.deepEqual(fromIif, original);
  assert.deepEqual(execFileSync(bun, ["interchange.mjs"], stdio), nodeBytes);
  execFileSync(bun, ["build", fixture, "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const source = readFileSync(join(dir, "browser.mjs"), "utf8");
  assert.doesNotMatch(source, /["']node:/);
  const bundle = new SourceTextModule(source, {
    context: createContext({ TextEncoder, TextDecoder, URL, WebAssembly, Uint8Array, ArrayBuffer, crypto: globalThis.crypto }),
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  await bundle.evaluate();
  const wasm = new Uint8Array(readFileSync(join(installed, "dist/wasm/ledger.wasm")));
  const browser = bundle.namespace.replayInterchange(wasm);
  assert.deepEqual(Buffer.from(JSON.stringify(browser)), nodeBytes);
  console.log(`${nodeBytes.length} identical interchange replay bytes on Node, Bun and a browser bundle without Node imports or globals.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
