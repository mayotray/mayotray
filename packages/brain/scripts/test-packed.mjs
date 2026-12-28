import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContext, SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const bun = process.env.MAYOTRAY_BUN ?? "bun";
assert.match(process.version, /^v24\./);
assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
const cwd = mkdtempSync(join(tmpdir(), "mayotray-brain-packed-"));
try {
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["host", "brain"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", cwd], { cwd: root });
  }
  const tarballs = readdirSync(cwd).filter(name => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 2);
  execFileSync("npm", ["install", "--offline", "--cache", join(cwd, "empty-cache"), "--ignore-scripts", "--no-fund",
    "--no-audit", "--no-update-notifier", ...tarballs.map(file => `./${file}`)], { cwd, stdio: "inherit" });
  copyFileSync(join(root, "packages/brain/test/scenario.mjs"), join(cwd, "scenario.mjs"));
  writeFileSync(join(cwd, "node.mjs"), `
    import { loadBrainWasm } from "@mayotray/brain/node";
    import { scenario } from "./scenario.mjs";
    process.stdout.write(await scenario(loadBrainWasm()));
  `);
  const node = execFileSync(process.execPath, ["node.mjs"], { cwd });
  assert.deepEqual(execFileSync(bun, ["node.mjs"], { cwd }), node);
  execFileSync(bun, ["build", "scenario.mjs", "--target=browser", "--format=esm", "--outfile=browser.mjs"], { cwd });
  const context = createContext({ crypto, TextEncoder, TextDecoder });
  const bundle = new SourceTextModule(readFileSync(join(cwd, "browser.mjs"), "utf8"), { context });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  await bundle.evaluate();
  const bytes = readFileSync(join(cwd, "node_modules/@mayotray/brain/dist/wasm/mayotray_brain.wasm"));
  const browser = await bundle.namespace.scenario(bytes);
  assert.deepEqual(Buffer.from(browser), node);
  const result = JSON.parse(browser);
  assert.equal(result.build, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(result.retained.tx, "9007199254740994");
  assert.equal(result.refusal.details.floor, result.retained.tx);
  console.log(`Offline Brain: ${node.length} identical bytes on Node 24, Bun 1.4 and browser bundle; SHA-256 ${result.build}`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
