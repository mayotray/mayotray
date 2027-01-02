import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cwd = mkdtempSync(join(tmpdir(), "mayotray-packed-"));
const bun = process.env.MAYOTRAY_BUN || "bun";
const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
try {
  for (const name of [...Object.keys(manifest.dependencies), manifest.name]) {
    execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", cwd], { cwd: root });
  }
  const tarballs = readdirSync(cwd).filter(f => f.endsWith(".tgz"));
  assert.equal(tarballs.length, Object.keys(manifest.dependencies).length + 1);
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}');
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs],
    { cwd, env: { ...process.env, npm_config_cache: join(cwd, "cache") } });
  for (const file of ["captures.mjs", "history.mjs", "durable.mjs", "records.mjs", "planning.mjs", "rates.mjs", "inventory.mjs", "measured.mjs",
    "emulate.mjs", "pipeline.mjs", "policy.mjs", "slides.mjs", "sql.mjs", "video.mjs", "config.mjs", "csv.mjs",
    "transition.pptx", "uncached.xlsx", "uncached-offset.xlsx"]) {
    copyFileSync(join(root, "test", file), join(cwd, file));
  }
  const bin = join(cwd, "node_modules/.bin/mayotray");
  const help = execFileSync(bin, ["--help"], { cwd, encoding: "utf8" });
  assert.match(help, /mayotray VERB/);
  assert.match(help, /skill\s+.*--skill/);
  assert.match(help, /--kind\s+Valid kinds: .*todos/);
  assert.deepEqual(execFileSync(bin, ["--skill"], { cwd }),
    readFileSync(join(root, "../../.agents/skills/mayotray/SKILL.md")));
  const { groups, capture } = await import(pathToFileURL(join(cwd, "captures.mjs")).href);
  const runtimes = [process.execPath, bun];
  for (const runtime of runtimes) {
    for (const flag of ["--version", "-V"]) {
      assert.equal(execFileSync(runtime, [bin, flag], { cwd, encoding: "utf8" }), `${manifest.version}\n`);
    }
  }
  const standalone = ["emulate", "pipeline"];
  let total = 0;
  for (const group of groups) {
    if (!standalone.includes(group)) total += await capture(group, bin, runtimes);
  }
  rmSync(join(cwd, "node_modules/@mayotray/sheet"), { recursive: true });
  for (const group of standalone) total += await capture(group, bin, runtimes);
  const versions = runtimes.map(runtime => execFileSync(runtime, ["--version"], { encoding: "utf8" }).trim());
  console.log(`${tarballs.length} offline tarballs; ${total} identical captures on Node ${versions[0]} and Bun ${versions[1]}`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
