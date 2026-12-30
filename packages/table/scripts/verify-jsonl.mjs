import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "mayotray-packed-jsonl-"));
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const browser = process.env.MAYOTRAY_BROWSER;

try {
  assert.match(process.version, /^v24\./);
  assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  for (const name of ["host", "table"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", dir], { cwd: root, stdio: "inherit" });
  }
  const tarballs = readdirSync(dir).filter(name => name.endsWith(".tgz")).sort();
  assert.equal(tarballs.length, 2);
  execFileSync("npm", ["install", "--offline", "--cache", join(dir, "empty-cache"), "--ignore-scripts", "--no-audit",
    "--no-update-notifier", ...tarballs.map(name => `./${name}`)], { cwd: dir, stdio: "inherit" });
  writeFileSync(join(dir, "consumer.ts"), `
    import { HostError, type Snapshot } from "@mayotray/table";
    import { exportJsonl, importJsonl, TableInterchangeError, type JsonlColumn } from "@mayotray/table/jsonl";
    const columns: JsonlColumn[] = [{ name: "x", kind: "decimal", scale: 2 }];
    const { snapshot, edits } = importJsonl('{"x":1.25}', { columns, partial: undefined });
    const bytes: Uint8Array = exportJsonl(snapshot satisfies Snapshot, { columns }).bytes;
    const failure: HostError = new TableInterchangeError("InvalidJson", { line: 1 });
    console.log(bytes, edits, failure.details);
  `);
  execFileSync(join(root, "node_modules/.bin/tsc"), ["--strict", "--exactOptionalPropertyTypes", "false", "--skipLibCheck",
    "false", "--noEmit", "--target", "ES2024", "--module", "NodeNext", "consumer.ts"], { cwd: dir, stdio: "inherit" });

  writeFileSync(join(dir, "replay.mjs"), String.raw`
    import { exportJsonl, importJsonl, TableInterchangeError } from "@mayotray/table/jsonl";
    import tools from "@mayotray/table/jsonl/tools.json" with { type: "json" };
    const source = '\ufeff\n{"z":false,"n":9223372036854775807,"v":0.0000000000000000000000000001,"payload":{"b":2,"a":[true,9007199254740993]},"text":"é🌿"}\r\n' +
      '{"v":-0,"payload":"text","date":"2000-02-29"}\n';
    const part = importJsonl(source, { partial: true });
    const out = exportJsonl(part.snapshot, { columns: part.columns });
    const copy = importJsonl(new Uint8Array(out.bytes), { columns: out.columns });
    if (JSON.stringify(copy.snapshot) !== JSON.stringify(part.snapshot)) throw new Error("Snapshot changed");
    const refusals = ['{"x":{"__pr\\u006fto__":true}}', '{"x":' + '['.repeat(10000), '{"x":1,}'].map(input => {
      try { importJsonl(input, { partial: true }); } catch (error) {
        if (error instanceof TableInterchangeError) return [error.name, error.code, error.details];
        throw error;
      }
      throw new Error("Accepted a malformed record");
    });
    globalThis.result = JSON.stringify([part, new TextDecoder().decode(out.bytes), refusals, tools.map(tool => tool.name)]);
  `);
  writeFileSync(join(dir, "run.mjs"), 'import "./replay.mjs"; process.stdout.write(globalThis.result);\n');
  const run = (bin, args) => execFileSync(bin, args, { cwd: dir, encoding: "utf8", timeout: 120_000 });
  const nodeResult = run(process.execPath, ["run.mjs"]);
  assert.deepEqual(JSON.parse(nodeResult)[2].map(item => item[1]), ["UnsafeKey", "LimitExceeded", "InvalidJson"]);
  assert.equal(run(bun, ["run.mjs"]), nodeResult, "Bun JSONL output differs from Node");

  run(bun, ["build", "replay.mjs", "--target=browser", "--format=iife", "--outfile=browser.js"]);
  const bundle = readFileSync(join(dir, "browser.js"), "utf8");
  assert.doesNotMatch(bundle, /["']node:/);
  const globals = { TextEncoder, TextDecoder };
  runInNewContext(bundle, globals, { timeout: 10_000 });
  assert.equal(globals.result, nodeResult, "Browser-targeted JSONL output differs from Node");
  if (browser) {
    const page = join(dir, "browser.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><pre id="result"></pre><script src="browser.js"></script>
<script>document.getElementById("result").textContent = encodeURIComponent(globalThis.result)</script>`);
    const output = run(browser, ["--headless", "--disable-gpu", "--disable-dev-shm-usage", "--no-sandbox",
      `--user-data-dir=${join(dir, "profile")}`, "--dump-dom", pathToFileURL(page).href]);
    const result = /<pre id="result">([\s\S]*?)<\/pre>/.exec(output)?.[1];
    assert.equal(decodeURIComponent(result ?? ""), nodeResult, "Browser JSONL output differs from Node");
  }
  console.log(`Offline install and external strict types passed; ${new TextEncoder().encode(nodeResult).length} identical bytes on Node 24, Bun 1.4 and the browser bundle${browser ? " (including a headless browser)" : ""}.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
