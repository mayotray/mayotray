import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-graph-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
try {
  assert.match(process.version, /^v24\./);
  assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["graph", "host"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", dir], { cwd: root, stdio: "inherit" });
  }
  const tarballs = readdirSync(dir).filter(name => name.endsWith(".tgz")).sort();
  assert.equal(tarballs.length, 2);
  execFileSync("npm", ["install", "--offline", "--cache", join(dir, "empty-cache"), "--ignore-scripts", "--no-fund",
    "--no-audit", "--no-update-notifier", ...tarballs.map(name => `./${name}`)], { cwd: dir, stdio: "inherit" });
  const installed = join(dir, "node_modules/@mayotray/graph");
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  for (const codec of ["dot", "jgf"]) {
    const entry = manifest.exports[`./${codec}`];
    assert.ok(existsSync(join(installed, entry.types)));
    assert.ok(existsSync(join(installed, entry.default)));
  }

  writeFileSync(join(dir, "replay.mjs"), String.raw`
    import { exportDot, importDot } from "@mayotray/graph/dot";
    import { exportJgf, importJgf } from "@mayotray/graph/jgf";

    export function replay() {
      const graph = importDot('digraph { a [label="risk"]; "中" -> a [weight=0] }');
      const jgf = exportJgf(graph);
      const dot = exportDot(importJgf(jgf));
      if (exportJgf(importDot(dot)) !== jgf) throw new Error("Interchange changed graph");
      return JSON.stringify({ graph, jgf, dot }) + "\n";
    }
  `);
  writeFileSync(join(dir, "run.mjs"), 'import { replay } from "./replay.mjs"; process.stdout.write(replay());\n');
  const nodeResult = execFileSync(process.execPath, ["run.mjs"], { cwd: dir, encoding: "utf8" });
  const bunResult = execFileSync(bun, ["run.mjs"], { cwd: dir, encoding: "utf8" });
  assert.ok(JSON.parse(nodeResult).graph.directed);
  assert.equal(bunResult, nodeResult);
  execFileSync(bun, ["build", "replay.mjs", "--target=browser", "--format=esm", "--outfile=browser.mjs"],
    { cwd: dir, stdio: "inherit" });
  const source = readFileSync(join(dir, "browser.mjs"), "utf8");
  assert.doesNotMatch(source, /["']node:/);
  const bundle = new SourceTextModule(source);
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const globals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  let browserResult;
  try {
    for (const key of globals) assert.ok(Reflect.deleteProperty(globalThis, key));
    await bundle.evaluate();
    browserResult = bundle.namespace.replay();
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  assert.equal(browserResult, nodeResult);
  console.log(`Packed DOT and JGF: ${new TextEncoder().encode(nodeResult).length} identical bytes on Node 24, Bun 1.4, and the browser-target bundle.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
