import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const bun = process.argv[2] ?? "bun";
const root = mkdtempSync(join(tmpdir(), "mayotray-scenarios-"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function run(runtime, cli, out, TZ) {
  mkdirSync(out, { recursive: true });
  return execFileSync(runtime, [cli, "--out", out], {
    env: { ...process.env, TZ },
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 10 * 1024 * 1024,
  });
}

function files(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

try {
  for (const [name, artifactCount] of [
    ["calendar-sheet-ops", 3], ["pi-durable-inspection", 6], ["mcp-bridge", 1],
    ["pipeline-adapters", 1], ["emulate-live-swap", 2],
  ]) {
    const cli = fileURLToPath(new URL(`${name}/dist/cli.js`, import.meta.url));
    const nodeDir = join(root, name, "node");
    const bunDir = join(root, name, "bun");
    const nodeReport = run(process.execPath, cli, nodeDir, "UTC");
    const bunReport = run(bun, cli, bunDir, "Pacific/Auckland");
    assert.ok(nodeReport.equals(bunReport), `${name}: JSON report differs on Node and Bun`);
    JSON.parse(nodeReport.toString("utf8"));
    const paths = files(nodeDir);
    assert.equal(paths.length, artifactCount, `${name}: unexpected number of exported files`);
    assert.deepEqual(paths, files(bunDir), `${name}: exported files differ on Node and Bun`);
    console.log(`${name}: ${nodeReport.length} report bytes, sha256 ${digest(nodeReport)}`);
    for (const path of paths) {
      const nodeFile = readFileSync(join(nodeDir, path));
      assert.ok(nodeFile.equals(readFileSync(join(bunDir, path))), `${name}: ${path} differs on Node and Bun`);
      console.log(`  ${path}: ${nodeFile.length} bytes, sha256 ${digest(nodeFile)}`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
