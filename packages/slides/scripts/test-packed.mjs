import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-slides-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const packages = ["host", "link", "sheet", "slides"];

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
  for (const file of ["README.md", "LICENSE", "tools.json", "pptx/tools.json",
    "dist/index.d.ts", "dist/node.d.ts", "dist/pptx.d.ts", "dist/pptx-node.d.ts"]) {
    assert.ok(existsSync(join(installed("slides"), file)), `Slides tarball omitted ${file}`);
  }
  for (const fixture of ["publication.ts", "run-packed.mjs"]) {
    cpSync(resolve(import.meta.dirname, "../test", fixture), join(dir, fixture));
  }
  const options = { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 };
  const nodeResult = execFileSync(process.execPath, ["run-packed.mjs"], options);
  const bunResult = execFileSync(bun, ["run-packed.mjs"], options);
  assert.ok(nodeResult.length > 0);
  assert.deepEqual(bunResult, nodeResult, "Bun publication differs from Node");

  execFileSync(bun, ["build", "publication.ts", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const url = pathToFileURL(join(dir, "browser.mjs"));
  const bundle = new SourceTextModule(readFileSync(url, "utf8"), {
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const load = (pkg, file) => new Uint8Array(readFileSync(join(installed(pkg), "dist/wasm", file)));
  const bytes = {
    slides: load("slides", "mayotray_slides.wasm"), pptx: load("slides", "mayotray_slides_pptx.wasm"),
    sheet: load("sheet", "tier0_calc.wasm"), link: load("link", "link.wasm"),
  };
  const nodeGlobals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = nodeGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  let browserResult;
  try {
    for (const key of nodeGlobals) assert.ok(Reflect.deleteProperty(globalThis, key), `Could not hide ${key}`);
    await bundle.evaluate();
    browserResult = await bundle.namespace.runPublication(bytes);
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  assert.deepEqual(Buffer.from(browserResult), nodeResult, "Browser publication differs from Node");
  console.log(`Offline install: ${nodeResult.length} identical bytes of PPTX, SVG, Link refusals, Brain storage and replay on Node 24, Bun 1.4 and browser bundle.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
