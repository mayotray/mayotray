import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hasRuntime } from "./check-fast.contracts.mjs";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "dist"), { recursive: true });
const cwd = mkdtempSync(join(root, "dist/consumer-"));
try {
  const imports = [];
  let count = 0;
  for (const file of globSync("packages/*/package.json", { cwd: root }).sort()) {
    const pkg = JSON.parse(readFileSync(join(root, file), "utf8"));
    if (pkg.private || pkg.kind === "cli") continue;
    assert(hasRuntime(pkg.exports?.["."]), `${pkg.name}: missing JavaScript root`);
    const link = join(cwd, "node_modules", pkg.name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(root, dirname(file)), link, "junction");
    count++;
    for (const [key, entry] of Object.entries(pkg.exports)) {
      if (!hasRuntime(entry)) continue;
      assert(!key.includes("*"), `${pkg.name}: expand wildcard JS export ${key} in consumer verification`);
      const specifier = pkg.name + key.slice(1);
      imports.push(`export * as entry${imports.length} from ${JSON.stringify(specifier)};`);
    }
  }
  assert(count, "No public SDKs found");
  writeFileSync(join(cwd, "consumer.mts"), imports.join("\n"));
  execFileSync("tsc", ["--ignoreConfig", "--module", "NodeNext", "--target", "ES2024", "--types", "node",
    "--strict", "--exactOptionalPropertyTypes", "false", "--skipLibCheck", "false", "--noEmit", "consumer.mts"],
    { cwd, stdio: "inherit" });
  console.log(`Verified strict declarations for ${imports.length} JavaScript exports in ${count} packages`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
