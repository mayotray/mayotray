import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
} finally {
  rmSync(dir, { recursive: true, force: true });
}
