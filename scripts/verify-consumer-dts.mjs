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
  const engines = [];
  let count = 0;
  for (const file of globSync("packages/*/package.json", { cwd: root }).sort()) {
    const pkg = JSON.parse(readFileSync(join(root, file), "utf8"));
    if (pkg.private || pkg.kind === "cli") continue;
    const name = pkg.name.split("/")[1];
    if (pkg.kind === "primitive" && !["history", "brain"].includes(name)) engines.push(name);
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
  assert(engines.length >= 31, "Missing durable primitives");
  const handles = [
    'import { createSession, type SessionOptions } from "@mayotray/host";',
    'import { createHistory } from "@mayotray/history";',
    'import { createSheetKit } from "@mayotray/sheet";',
    'declare const options: SessionOptions, wasm: Uint8Array<ArrayBuffer>;',
    'declare const planCalendar: import("@mayotray/plan").CalendarInput;',
    'declare const blueprint: import("@mayotray/workflow").Blueprint;',
    'const session = createSession(options);',
  ];
  for (const name of engines) {
    const factory = "createDurable" + (name === "timetravel" ? "TimeTravel" : name[0].toUpperCase() + name.slice(1));
    const extra = name === "plan" ? ", calendar: planCalendar" : name === "workflow" ? ", blueprint" : "";
    handles.push(`import { ${factory} } from "@mayotray/${name}";`,
      `export const ${name} = session.open("${name}", ${factory}, { wasm${extra} });`, `${name}.snapshot();`);
  }
  handles.push("type Reject<T extends false> = T;",
    'export type SheetWasm = Reject<string extends Parameters<typeof createDurableSheet>[0]["wasm"] ? true : false>;',
    "export type SheetKitWasm = Reject<{ wasm: string } extends Parameters<typeof createSheetKit>[0] ? true : false>;",
    `const sources = [${engines.join(", ")}] as const;`,
    "const history = createHistory({ wasm });",
    'history.tag("scope", "name", sources);',
    'history.inspect("scope", "name", sources);',
    'history.forkWorkspace("scope", "name", sources, new Map<string, string>());');
  writeFileSync(join(cwd, "consumer.mts"), [...imports, ...handles].join("\n"));
  execFileSync("tsc", ["--ignoreConfig", "--module", "NodeNext", "--target", "ES2024", "--types", "node",
    "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck", "false", "--declaration", "--emitDeclarationOnly", "consumer.mts"],
    { cwd, stdio: "inherit" });
  console.log(`Verified strict declaration emit for ${imports.length} JavaScript exports in ${count} packages and ${engines.length} durable handles`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
