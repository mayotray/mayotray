import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runScenario } from "./run.js";

const { values: { out } } = parseArgs({ options: { out: { type: "string" } } });
const { report, proof } = await runScenario();
if (out !== undefined) {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "order-slice.json"), `${JSON.stringify(proof, null, 2)}\n`);
}
console.log(JSON.stringify(report, null, 2));
