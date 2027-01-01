import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hasRuntime } from "./check-fast.contracts.mjs";

const factoryConsumers = {
  brain: `
    import { createBrain } from "@mayotray/brain";
    export const brain = createBrain({ wasm });
  `,
  cloudflare: `
    import { createWorkerHost } from "@mayotray/cloudflare";
    declare const module: WebAssembly.Module;
    declare const workerOptions: Omit<Parameters<typeof createWorkerHost>[1], "kit">;
    export const worker = createWorkerHost(module, { ...workerOptions, kit: createSheetKit({ wasm }) });
  `,
  history: `
    import { createHistory } from "@mayotray/history";
    const history = createHistory({ wasm });
  `,
  host: `
    import { createSession, type SessionOptions } from "@mayotray/host";
    declare const options: SessionOptions;
    export const session = createSession(options);
  `,
  kv: `
    import { createMemoryKV } from "@mayotray/kv";
    import { createSqliteKV } from "@mayotray/kv/sqlite";
    export const memory = createMemoryKV();
    export const sqlite = createSqliteKV({ path: ":memory:" });
  `,
  pdf: `
    import { createPdf } from "@mayotray/pdf";
    export const pdf = createPdf({ wasm });
  `,
  selection: `
    import { createMemorySelectionLog, createSelections } from "@mayotray/selection";
    export const selection = createSelections({
      actor: "editor", brain, authorize: () => true, log: createMemorySelectionLog<string>(),
      head: async () => ({ tx: "1", engine: "board/1", digest: "a".repeat(64) }),
      resolve: rule => rule.inputs.map(ref => ref === rule.block.source),
    });
  `,
  tray: `
    import { openTray } from "@mayotray/tray";
    import { openSqliteTray } from "@mayotray/tray/sqlite/node";
    const trayWasm = { brain: wasm, link: wasm, sheet: wasm };
    export const tray = openTray({ wasm: trayWasm });
    export const sqliteTray = openSqliteTray({ path: "tray.sqlite", wasm: trayWasm });
  `,
};

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "dist"), { recursive: true });
const cwd = mkdtempSync(join(root, "dist/consumer-"));
try {
  const imports = [];
  const engines = [];
  const factories = [];
  let count = 0;
  for (const file of globSync("packages/*/package.json", { cwd: root }).sort()) {
    const pkg = JSON.parse(readFileSync(join(root, file), "utf8"));
    if (pkg.private) continue;
    const name = pkg.name.split("/")[1];
    if (pkg.kind !== "cli") {
      assert(hasRuntime(pkg.exports?.["."]), `${pkg.name}: missing JavaScript root`);
      if (Object.hasOwn(factoryConsumers, name)) factories.push(factoryConsumers[name]);
      else {
        assert(pkg.kind === "primitive", `${pkg.name}: add a consumer that exports an inferred factory result`);
        engines.push(name);
      }
    }
    const link = join(cwd, "node_modules", pkg.name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(root, dirname(file)), link, "junction");
    count++;
    for (const [key, entry] of Object.entries(pkg.exports ?? {})) {
      if (!hasRuntime(entry)) continue;
      assert(!key.includes("*"), `${pkg.name}: expand wildcard JS export ${key} in consumer verification`);
      const specifier = pkg.name + key.slice(1);
      imports.push(`export * as entry${imports.length} from ${JSON.stringify(specifier)};`);
    }
  }
  assert(count, "No public SDKs found");
  assert(engines.length >= 31, "Missing durable primitives");
  const handles = [
    'import { createSheetKit } from "@mayotray/sheet";',
    'declare const wasm: Uint8Array<ArrayBuffer>;',
    'declare const planCalendar: import("@mayotray/plan").CalendarInput;',
    'declare const blueprint: import("@mayotray/workflow").Blueprint;',
    ...factories,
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
    'export const historyTag = history.tag("scope", "name", sources);',
    'export const historyInspection = history.inspect("scope", "name", sources);',
    'export const historyFork = history.forkWorkspace("scope", "name", sources, new Map<string, string>());');
  writeFileSync(join(cwd, "consumer.mts"), [...imports, ...handles].join("\n"));
  execFileSync("tsc", ["--ignoreConfig", "--module", "NodeNext", "--target", "ES2024", "--types", "node",
    "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck", "false", "--declaration", "--emitDeclarationOnly", "consumer.mts"],
    { cwd, stdio: "inherit" });
  console.log(`Verified strict declaration emit: ${imports.length} JavaScript exports across ${count} public packages, ${engines.length} durable handles and factories in ${factories.length} more packages`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
