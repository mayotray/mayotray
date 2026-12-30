#!/usr/bin/env node
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === "--skill" || argv[0] === "skill")) {
  process.stdout.write(readFileSync(new URL("./SKILL.md", import.meta.url)));
} else if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-V")) {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  process.stdout.write(`${version}\n`);
} else {
  const { runReport } = await import("./report.js");
  await runReport(argv);
}
