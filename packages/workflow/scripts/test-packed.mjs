import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const bun = process.env.MAYOTRAY_BUN ?? "bun";
assert.match(process.version, /^v24\./);
assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
const cwd = mkdtempSync(join(tmpdir(), "mayotray-workflow-packed-"));
try {
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["host", "brain", "workflow"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", cwd], { cwd: root });
  }
  const tarballs = readdirSync(cwd).filter(name => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 3);
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "--no-update-notifier",
    ...tarballs.map(file => `./${file}`)], { cwd, stdio: "inherit" });
  for (const file of ["README.md", "LICENSE", "dist/index.d.ts", "dist/node.d.ts"]) {
    assert(existsSync(join(cwd, "node_modules/@mayotray/workflow", file)), `Missing ${file}`);
  }
  for (const name of ["purchase.ts", "run-packed.mjs"]) cpSync(join(root, "packages/workflow/test", name), join(cwd, name));
  execFileSync(bun, ["build", "purchase.ts", "--target=browser", "--outfile=browser.mjs"], { cwd, stdio: "inherit" });
  const run = (command, TZ) => execFileSync(command, ["run-packed.mjs"], { cwd, env: { ...process.env, TZ } });
  const node = run(process.execPath, "Asia/Tokyo");
  assert.deepEqual(run(bun, "America/Chicago"), node);
  console.log(`Offline workflow: ${node.length} identical bytes on Node 24, Bun 1.4 and browser-target bundle.`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
