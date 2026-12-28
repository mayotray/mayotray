import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScenario } from "./run.js";

const args = process.argv.slice(2);
const output = args[0] === "--out" ? args[1] : undefined;
if (args.length && (args.length !== 2 || !output)) {
  throw new Error("Usage: node dist/cli.js [--out <directory>]");
}

const { report, artifacts } = await runScenario();
if (output) {
  await mkdir(output, { recursive: true });
  for (const [file, content] of Object.entries(artifacts)) {
    await writeFile(join(output, file), content, "utf8");
  }
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
