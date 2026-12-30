import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-schedule-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const packages = ["brain", "host", "schedule"];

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
  const scope = join(dir, "node_modules", "@mayotray");
  assert.deepEqual(readdirSync(scope).sort(), packages);
  const installed = join(scope, "schedule");
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies), ["@mayotray/host"]);
  for (const file of ["README.md", "LICENSE", "tools.json", "dist/index.d.ts", "dist/node.d.ts", "dist/wasm/schedule.wasm"]) {
    assert.ok(existsSync(join(installed, file)), `Schedule tarball omitted ${file}`);
  }
  const fixtures = ["replay.ts", "run-packed.mjs"];
  for (const fixture of fixtures) cpSync(resolve(import.meta.dirname, "../test", fixture), join(dir, fixture));
  cpSync(join(scope, "brain/dist/wasm/mayotray_brain.wasm"), join(dir, "brain.wasm"));
  const options = { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 120_000, stdio: ["ignore", "pipe", "inherit"] };
  console.error("Node 24 Schedule replay");
  const nodeResult = execFileSync(process.execPath, ["--no-liftoff", "--no-wasm-lazy-compilation", "run-packed.mjs"], options);
  console.error("Bun 1.4 Schedule replay");
  const bunResult = execFileSync(bun, ["run-packed.mjs"], options);
  assert.ok(nodeResult.length > 0);
  assert.deepEqual(bunResult, nodeResult, "full dispatch responses and persisted history must match across runtimes");
  console.log(`${packages.length} tarballs installed offline; ${nodeResult.length} identical replay bytes on Node 24 and Bun 1.4.`);

  execFileSync(bun, ["build", "replay.ts", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const url = pathToFileURL(join(dir, "browser.mjs"));
  const bundle = new SourceTextModule(readFileSync(url, "utf8"), {
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const schedule = new Uint8Array(readFileSync(join(installed, "dist/wasm/schedule.wasm")));
  const brain = new WebAssembly.Module(readFileSync(join(dir, "brain.wasm")));
  const nodeGlobals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = nodeGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  let browserResult;
  try {
    for (const key of nodeGlobals) assert.ok(Reflect.deleteProperty(globalThis, key), `Could not hide ${key}`);
    await bundle.evaluate();
    browserResult = await bundle.namespace.replay(schedule, brain);
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  assert.deepEqual(Buffer.from(browserResult), nodeResult, "browser replay must match Node");
  console.log("The packed browser-target bundle matched all replay bytes without Node imports or globals.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
