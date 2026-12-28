import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const planted = args.includes("--plant-bug");
const suite = args.find(arg => arg.startsWith("--suite="))?.slice(8) ?? "judge";
if (!args.includes("--plant-bug") && !args.includes("--fixed")) {
  console.error("usage: node judge.mjs --fixed | --plant-bug [--suite=judge|sqlite|all]");
  process.exit(2);
}
const suites = {
  judge: { path: "packages/stress-tear/test/judge.test.ts", failures: 3 },
  sqlite: { path: "packages/stress-tear/test/sqlite.test.ts", failures: 1 },
};
if (suite !== "all" && !Object.hasOwn(suites, suite)) {
  console.error(`unknown suite: ${suite}`);
  process.exit(2);
}
const selected = Object.entries(suites).filter(([name]) => suite === "all" || suite === name);

function vitest(path, extra = [], plant = planted, replay) {
  const env = { ...process.env, PLANT_BUG: plant ? "1" : "0" };
  if (replay) env.PBT_REPLAY = replay;
  else if (planted) delete env.PBT_REPLAY;
  return spawnSync("pnpm", ["exec", "vitest", "run", path, "--hideSkippedTests", ...extra], {
    cwd: root, encoding: "utf8", env,
  });
}

if (!planted) {
  for (const [, { path }] of selected) {
    const run = vitest(path, [], false);
    process.stdout.write(run.stdout ?? "");
    process.stderr.write(run.stderr ?? "");
    if (run.status !== 0) process.exit(run.status ?? 1);
  }
  process.exit(0);
}

let ok = true;
for (const [name, { path, failures }] of selected) {
  const run = vitest(path);
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  const matches = [...output.matchAll(/PBT_REPLAY=(tpbt2_[A-Za-z0-9_-]+) npx vitest run '([^']+)' -t '([^']+)'/g)];
  const tokens = [...new Map(matches.map(match => [match[1], { token: match[1], path: match[2], title: match[3] }])).values()];
  console.log(`${name}: ${tokens.length} distinct planted failures (exit ${run.status})`);
  for (const line of output.split("\n").filter(line => line.includes("FAIL ") || line.includes("Minimal counterexample:") || line.includes("AssertionError") || line.includes("expected ")).slice(0, 12)) {
    console.log(`  ${line.trim()}`);
  }
  if (run.status !== 1 || tokens.length !== failures) ok = false;
  for (const item of tokens) {
    const replayPlanted = vitest(item.path, ["-t", item.title], true, item.token);
    const replayFixed = vitest(item.path, ["-t", item.title], false, item.token);
    const calibrated = replayPlanted.status === 1 && replayFixed.status === 0;
    if (!calibrated) ok = false;
    console.log(`  ${calibrated ? "CALIBRATED" : "MISCALIBRATED"} ${item.title}`);
    console.log(`    PBT_REPLAY=${item.token} pnpm exec vitest run '${item.path}' -t '${item.title}'`);
  }
}
console.log(ok ? "planted failures rejected and their replay tokens pass when fixed" : "planted calibration failed");
process.exit(ok ? 0 : 1);
