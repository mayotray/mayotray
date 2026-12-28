import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

export function buildNativeOracle(cwd: string, name: string, kits: string[], source: string): string {
  for (const file of ["workspace.blood", "package.lock"]) cpSync(join(root, file), join(cwd, file));
  const probe = join(cwd, "blood", `mayotray_${name}`);
  mkdirSync(probe, { recursive: true });
  for (const kit of kits) {
    const path = `blood/mayotray_${kit}`;
    cpSync(join(root, path), join(cwd, path), { recursive: true });
  }
  const entry = `mayotray.${name}.main`;
  const deps = kits.map(kit => `Dep { name: "mayotray.${kit}" }`).join(", ");
  writeFileSync(join(probe, "package.blood"), `Package {
    name: "mayotray.${name}"
    entry: "${entry}"
    caps: [.Stdio]
    deps: [${deps}]
}
`);
  writeFileSync(join(probe, "main.blood"), source);
  const output = join(cwd, name);
  const options = { cwd, stdio: "inherit" as const, timeout: 120_000 };
  execFileSync("blood", ["pkg", "fetch"], options);
  execFileSync("blood", ["build", entry, "--release", "-o", output], options);
  return output;
}
