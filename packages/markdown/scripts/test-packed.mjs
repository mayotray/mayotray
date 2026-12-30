import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createContext, SourceTextModule } from "node:vm";

const cwd = mkdtempSync(join(tmpdir(), "mayotray-packed-markdown-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
try {
  assert.match(process.version, /^v24\./);
  assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["@mayotray/host", "@mayotray/markdown"]) {
    execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", cwd], { stdio: "inherit" });
  }
  const packages = readdirSync(cwd).filter(file => file.endsWith(".tgz"));
  assert.equal(packages.length, 2);
  execFileSync("npm", ["install", "--offline", "--cache", join(cwd, "empty-cache"), "--ignore-scripts",
    "--no-fund", "--no-audit", "--no-update-notifier", ...packages.map(file => `./${file}`)], { cwd, stdio: "inherit" });
  copyFileSync(new URL("../test/run-packed.mjs", import.meta.url), join(cwd, "run-packed.mjs"));
  writeFileSync(join(cwd, "node.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { markdownWasmUrl } from "@mayotray/markdown";
    import { loadMarkdownWasm } from "@mayotray/markdown/node";
    import { publish } from "./run-packed.mjs";
    const wasm = loadMarkdownWasm();
    assert.equal(import.meta.resolve("@mayotray/markdown/wasm/markdown.wasm"), markdownWasmUrl.href);
    assert.deepEqual(wasm, readFileSync(markdownWasmUrl));
    process.stdout.write(await publish(wasm));
  `);
  const node = execFileSync(process.execPath, ["node.mjs"], { cwd });
  const optimized = execFileSync(process.execPath, ["--no-liftoff", "--no-wasm-lazy-compilation", "node.mjs"], { cwd });
  assert.deepEqual(optimized, node, "Optimizing compilation changed the document");
  assert.deepEqual(execFileSync(bun, ["node.mjs"], { cwd }), node, "Bun document differs from Node");

  execFileSync(bun, ["build", "run-packed.mjs", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd, stdio: "inherit" });
  const url = pathToFileURL(join(cwd, "browser.mjs"));
  const bundle = new SourceTextModule(readFileSync(url, "utf8"), {
    context: createContext({ TextEncoder, TextDecoder, URL, atob, btoa, crypto }),
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  await bundle.evaluate();
  const wasm = readFileSync(join(cwd, "node_modules/@mayotray/markdown/dist/wasm/markdown.wasm"));
  const module = new WebAssembly.Module(wasm);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  assert.deepEqual(Buffer.from(await bundle.namespace.publish(wasm)), node, "Browser document differs from Node");
  console.log("Offline tarballs: identical Markdown results and SHA-256 on Node 24, Bun 1.4 and a browser bundle.");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
