import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectedPaths, verifyWasmIdentity } from "./wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const { artifacts } = JSON.parse(readFileSync(resolve(root, "dist/wasm-manifest.json"), "utf8"));
assert.deepEqual(artifacts.map(a => a.mayotray.artifactPath).sort(), [...expectedPaths].sort(),
  "The manifest must include each public Wasm artifact exactly once");

for (const artifact of artifacts) {
  const path = artifact.mayotray.artifactPath;
  const bytes = readFileSync(resolve(root, path));
  verifyWasmIdentity(artifact, bytes);
  const entry = path.endsWith("/sheet_xlsx.wasm") ? "mayotray_sheet_xlsx_run" :
    path.startsWith("packages/sheet/dist/wasm/tier") ? "mayotray_sheet_run" :
      path === "packages/link/dist/wasm/link.wasm" ? "mayotray_link_run" : "mayotray_run";
  const child = spawnSync(process.execPath, ["--no-liftoff", "--no-wasm-lazy-compilation", "--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { verifyWasm } from "./scripts/build-wasm-shared.mjs";
    verifyWasm(readFileSync(0), process.argv[1]);
  `, entry], { cwd: root, input: bytes, stdio: ["pipe", "inherit", "inherit"], timeout: 120_000 });
  assert(!child.error && !child.signal && child.status === 0,
    `${path}: eager compilation failed (${child.error ?? child.signal ?? child.status})`);
}
console.log(`Verified eager V8 compilation, zero imports and six ABI exports for ${artifacts.length} Wasm artifacts`);
