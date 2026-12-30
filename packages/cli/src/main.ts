#!/usr/bin/env node
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === "--skill" || argv[0] === "skill")) {
  process.stdout.write(readFileSync(new URL("./SKILL.md", import.meta.url)));
} else {
  const { runReport } = await import("./report.js");
  await runReport(argv);
}
