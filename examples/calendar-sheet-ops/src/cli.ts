import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runScenario } from "./run.js";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const { report, artifacts } = await runScenario();
if (values.out !== undefined) {
  const out = values.out;
  await mkdir(out, { recursive: true });
  await Promise.all(Object.entries(artifacts).map(([name, content]) => writeFile(join(out, name), content)));
}
console.log(JSON.stringify(report, null, 2));
