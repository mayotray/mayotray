import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-doc-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const packages = ["host", "brain", "link", "sheet", "ledger", "doc"];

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
  for (const file of ["README.md", "LICENSE", "tools.json", "docx/tools.json",
    "dist/index.d.ts", "dist/node.d.ts", "dist/docx.d.ts", "dist/docx-node.d.ts",
    "dist/wasm/mayotray_doc.wasm", "dist/wasm/mayotray_doc_docx.wasm"]) {
    assert.ok(existsSync(join(installed("doc"), file)), `Doc tarball omitted ${file}`);
  }
  for (const fixture of ["browser.ts", "deck-pipeline.ts", "run-packed.mjs"]) {
    cpSync(resolve(import.meta.dirname, "../test", fixture), join(dir, fixture));
  }
  const options = { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 };
  const nodeResult = execFileSync(process.execPath, ["run-packed.mjs", "node.docx"], options);
  const bunResult = execFileSync(bun, ["run-packed.mjs", "bun.docx"], options);
  const nodeZip = readFileSync(join(dir, "node.docx"));
  assert.deepEqual(readFileSync(join(dir, "bun.docx")), nodeZip, "Bun DOCX differs from Node");
  assert.ok(nodeResult.length > 0);
  assert.deepEqual(bunResult, nodeResult, "packed deck transcript and complete Brain storage must match across runtimes");
  console.log(`${packages.length} tarballs installed offline; ${nodeResult.length} identical ten-deck replay bytes on Node 24 and Bun 1.4.`);

  execFileSync(bun, ["build", "browser.ts", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const url = pathToFileURL(join(dir, "browser.mjs"));
  const bundle = new SourceTextModule(readFileSync(url, "utf8"), {
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const docBytes = readFileSync(join(installed("doc"), "dist/wasm/mayotray_doc.wasm"));
  const docxBytes = readFileSync(join(installed("doc"), "dist/wasm/mayotray_doc_docx.wasm"));
  const brainBytes = readFileSync(join(installed("brain"), "dist/wasm/mayotray_brain.wasm"));
  const nodeGlobals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = nodeGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  let browserZip;
  try {
    for (const key of nodeGlobals) assert.ok(Reflect.deleteProperty(globalThis, key), `Could not hide ${key}`);
    await bundle.evaluate();
    assert.equal(await bundle.namespace.render(docBytes, brainBytes), "# Browser deck\n");
    browserZip = bundle.namespace.publish(docBytes, docxBytes);
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  assert.deepEqual(Buffer.from(browserZip), nodeZip, "Browser DOCX differs from Node");
  console.log(`Offline install: ${nodeZip.length} identical DOCX bytes on Node 24, Bun 1.4 and browser bundle.`);
  console.log("Packed browser bundle applied a Brain transaction and rendered Markdown without Node globals or imports.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
