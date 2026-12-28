import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runScenario } from "./run.js";

const { values: { out } } = parseArgs({ options: { out: { type: "string" } } });
const { report, artifact } = await runScenario();
if (out !== undefined) {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "studio.ics"), artifact);
}
console.log(JSON.stringify(report, null, 2));
