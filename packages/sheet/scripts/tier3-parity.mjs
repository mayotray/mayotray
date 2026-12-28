import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [sdk, runtimes] = process.argv.slice(2);
const bun = resolve(runtimes, "node_modules/@oven/bun-linux-x64/bin/bun");
const workerd = resolve(runtimes, "node_modules/@cloudflare/workerd-linux-64/bin/workerd");
assert.match(process.versions.node, /^24\./);
assert.match(execFileSync(bun, ["--version"], { encoding: "utf8" }), /^1\.4\./);

const cwd = mkdtempSync(resolve(sdk, "tier3-parity-"));
try {
  copyFileSync(new URL("./tier3-replay.mjs", import.meta.url), join(cwd, "replay.mjs"));
  writeFileSync(join(cwd, "packed.mjs"), `
    import { readFileSync, writeFileSync } from "node:fs";
    import { replay } from "./replay.mjs";
    const tier = process.argv[2];
    const file = import.meta.resolve("@mayotray/sheet/wasm/" + tier + ".wasm");
    const bytes = readFileSync(new URL(file));
    if (!process.versions.bun) writeFileSync("engine.wasm", bytes);
    process.stdout.write(await replay(new WebAssembly.Module(bytes), tier, readFileSync("cases.jsonl", "utf8")));
  `);
  writeFileSync(join(cwd, "worker.js"), `
    import { replay } from "./replay.js";
    import module from "./engine.wasm";
    import tier from "./tier.txt";
    import expected from "./node.txt";
    import cases from "./cases.jsonl";
    export default { async test() {
      if (await replay(module, tier, cases) !== expected) throw Error(tier + " workerd reply drift");
    }};
  `);
  writeFileSync(join(cwd, "test.capnp"), `
    using Workerd = import "/workerd/workerd.capnp";
    const config :Workerd.Config = (services = [(name = "sheet", worker = (
      compatibilityDate = "2026-12-09",
      modules = [
        (name = "worker.js", esModule = embed "worker.js"),
        (name = "replay.js", esModule = embed "replay.js"),
        (name = "engine.wasm", wasm = embed "engine.wasm"),
        (name = "tier.txt", text = embed "tier.txt"),
        (name = "cases.jsonl", text = embed "cases.jsonl"),
        (name = "node.txt", text = embed "node.txt")
      ]
    ))]);
  `);
  execFileSync(bun, ["build", "replay.mjs", "--target=browser", "--outfile=replay.js"], { cwd, stdio: "inherit" });
  const fixtures = new URL("../test/m5/fixtures/", import.meta.url);
  const files = readdirSync(fixtures).filter(file => file.endsWith(".jsonl") && file !== "catalog.jsonl");
  const options = { cwd, maxBuffer: 64 * 1024 * 1024 };
  for (const [level, tier] of ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"].entries()) {
    const cases = files.flatMap(file => readFileSync(new URL(file, fixtures), "utf8").trimEnd().split("\n"))
      .filter(line => {
        const history = JSON.parse(line);
        return history.tier === level || history.minTier <= level;
      });
    assert.equal(cases.length, [696, 776, 849, 966][level], `${tier} M5 history count`);
    writeFileSync(join(cwd, "cases.jsonl"), cases.join("\n"));
    const args = ["packed.mjs", tier];
    const expected = execFileSync(process.execPath, args, options);
    assert(execFileSync(bun, args, options).equals(expected), `${tier} Bun reply drift`);
    writeFileSync(join(cwd, "node.txt"), expected);
    writeFileSync(join(cwd, "tier.txt"), tier);
    execFileSync(workerd, ["test", "test.capnp"], { cwd, stdio: "inherit" });
    console.log(`${tier}: ${cases.length} M5 histories plus durable replay, ${expected.length} identical reply bytes on Node, Bun and workerd`);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
