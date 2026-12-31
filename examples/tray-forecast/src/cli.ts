import { runScenario } from "./run.js";

const report = await runScenario();
console.log(JSON.stringify(report, null, 2));
