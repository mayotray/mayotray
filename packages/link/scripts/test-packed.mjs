import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
assert.match(process.version, /^v24\./);
assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);

try {
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["host", "sheet", "table", "calendar", "facts", "link"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", dir], { cwd: root, stdio: "inherit" });
  }
  const tarballs = readdirSync(dir).filter(name => name.endsWith(".tgz")).sort();
  assert.equal(tarballs.length, 6);
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "--no-update-notifier",
    ...tarballs.map(path => `./${path}`)],
    { cwd: dir, stdio: "inherit" });
  for (const name of ["table", "calendar", "facts", "link"]) {
    const installed = join(dir, "node_modules/@mayotray", name);
    for (const file of ["README.md", "LICENSE", "dist/index.d.ts"]) assert(existsSync(join(installed, file)), `${name} omitted ${file}`);
  }
  for (const name of ["pressure.ts", "packed-public.mjs", "run-packed.mjs"]) {
    cpSync(join(root, "packages/link/test", name), join(dir, name));
  }
  execFileSync(bun, ["build", "packed-public.mjs", "--target=browser", "--outfile=browser.mjs"], { cwd: dir, stdio: "inherit" });
  const args = ["run-packed.mjs"];
  const nodeResult = execFileSync(process.execPath, args, { cwd: dir });
  const bunResult = execFileSync(bun, args, { cwd: dir });
  assert.deepEqual(bunResult, nodeResult);
  console.log("Six tarballs installed offline; browser bundle and direct imports agree on XLSX bytes and Link settlement. Node 24 and Bun 1.4 reports match, including the five-kit pressure test.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
