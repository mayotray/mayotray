import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkFast, formatDiagnostic, workspaceRoot } from "./check-fast.mjs";

const roots = [];
const calc = "packages/calc";
const cli = "packages/cli";
const core = "blood/mayotray_calc";
const manifest = `${calc}/package.json`;
const source = `${calc}/src/index.ts`;
const descriptor = `${calc}/tools.json`;
const bloodManifest = `${core}/package.blood`;
const catalogs = ["README.md", ".agents/skills/mayotray/SKILL.md"];
const json = value => JSON.stringify(value, null, 2) + "\n";
const mit = readFileSync(join(workspaceRoot, "LICENSE"), "utf8").split("Third-party notices")[0];
const readme = `# Package

\`\`\`sh
npm install @mayotray/calc @mayotray/cli
\`\`\`

\`\`\`sh
blood pkg add --path ${core} --name mayotray.calc github:mayotray/mayotray@v0.3.0
\`\`\`

## Trust Boundary

The host owns persistence.
`;
const blood = name => `// SPDX-License-Identifier: MIT\nPackage {\n    name: "${name}"\n    caps: []\n}\n`;
const exportsAt = name => ({ types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` });
const publicMetadata = { description: "Test SDK", repository: "https://github.com/mayotray/mayotray", engines: { node: ">=24" } };
const fixed = () => ({ type: "object", properties: { x: { type: "integer" } }, additionalProperties: false });
const tools = () => [{ name: "mayotray.calc.inspect", description: "Inspect the snapshot.", inputSchema: fixed(),
  outputSchema: fixed(), mode: "inspect" }];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mayotray-fast-"));
  roots.push(root);
  const read = path => readFileSync(join(root, path), "utf8");
  const write = (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : json(content));
  };
  function update(path, change) {
    const value = JSON.parse(read(path));
    change(value);
    write(path, value);
  }
  write("LICENSE", mit);
  for (const path of catalogs) write(path, "The 2 public packages are `@mayotray/calc` and `@mayotray/cli`.\n");
  for (const path of [calc, cli]) {
    write(`${path}/LICENSE`, mit);
    write(`${path}/README.md`, readme);
  }
  write(manifest, { ...publicMetadata, name: "@mayotray/calc", version: "0.3.0", kind: "primitive", license: "MIT",
    exports: { ".": exportsAt("index"), "./node": exportsAt("node"), "./testing": exportsAt("probe"),
      "./data/*.json": "./data/*.json", "./tools.json": "./tools.json", "./package.json": "./package.json" } });
  write(`${cli}/package.json`, { ...publicMetadata, name: "@mayotray/cli", version: "0.3.0", license: "MIT", kind: "cli",
    exports: { "./package.json": "./package.json" }, dependencies: { "@mayotray/calc": "workspace:^" } });
  write(`${cli}/src/registry.ts`, "const adapter = () => 1;\nexport const engines = { calc: adapter() };\n");
  write(descriptor, tools());
  write(source, "export const one = 1;\n");
  write(`${calc}/src/node.ts`, "export { readFile } from 'node:fs/promises';\n");
  write(`${calc}/src/probe.ts`, "export const invocation = process.argv;\n");
  write(bloodManifest, blood("mayotray.calc"));
  write(`${core}_wasm/package.blood`, blood("mayotray.calc_wasm"));
  const remove = path => rmSync(join(root, path));
  return { root, read, write, update, remove, check: () => checkFast(root) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hasRule(gate, rule, path, line) {
  const hits = gate.check();
  const hit = hits.find(item => item.rule === rule && item.path === path && (line === undefined || item.line === line));
  expect(hit, hits.map(formatDiagnostic).join("\n")).toBeDefined();
  expect(formatDiagnostic(hit)).toMatch(/^[^:\n]+:\d+ \[[a-z-]+\] [^\r\n]+ -> Fix: [^\r\n]+$/);
  return hit;
}

describe("check:fast", () => {
  it("keeps device text measurement and clock deadlines out of diagram rendering", () => {
    const f = fixture();
    const path = "packages/diagram/src/render.ts";
    f.write("packages/diagram/package.json", { ...JSON.parse(f.read(manifest)), name: "@mayotray/diagram" });
    f.write(path, "export const width = c => c['measureText']('x');\nexport const t = Date.now();\n");
    expect(f.check().filter(hit => hit.rule === "sdk-diagram-ambient").map(hit => hit.line)).toEqual([1, 2]);
  });

  it("passes the clean repository and never requires generated output in a minimal clean workspace", () => {
    expect(checkFast().map(formatDiagnostic)).toEqual([]);
    expect(fixture().check().map(formatDiagnostic)).toEqual([]);
  }, 15_000);

  it("produces stable sorted output, exact source lines, and exit code 1", () => {
    const f = fixture();
    f.write(source, "// Non-ASCII: 🧮\nexport const bad = process.env.NODE_ENV;\n\nconsole['log'](bad);\n" +
      "export const url = new URL('./wasm/calc.wasm', import.meta.url);\n");
    f.write(`${core}/seams.test.ts`, "debugger;\n");
    f.write(`${core}/unsafe.blood`, "\n\nlet bad = std.crypto.value\n");
    const expected = [
      `${core}/seams.test.ts:1 [js-debugger]`,
      `${core}/unsafe.blood:3 [blood-forbidden-module]`,
      `${source}:2 [js-browser-node]`,
      `${source}:4 [js-console-log]`,
      `${source}:5 [js-browser-import-meta-url]`,
    ];
    const signature = () => f.check().map(hit => `${hit.path}:${hit.line} [${hit.rule}]`);
    expect(signature()).toEqual(expected);
    expect(signature()).toEqual(expected);
    cpSync(join(workspaceRoot, "scripts"), join(f.root, "scripts"), { recursive: true });
    symlinkSync(join(workspaceRoot, "node_modules"), join(f.root, "node_modules"), "junction");
    const result = spawnSync(process.execPath, [join(f.root, "scripts/check-fast.mjs")], { cwd: f.root, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toEqual(f.check().map(formatDiagnostic));
  });
});

describe("cross-wave guardrails", () => {
  it("checks the RPC prototype through imports and inheritance, not fields or unrelated classes", () => {
    const f = fixture();
    const base = `${calc}/test/base.ts`;
    const child = `${calc}/test/child.ts`;
    f.write(base, `import { DurableObject as ObjectBase } from "cloudflare:workers";
export class Base extends ObjectBase<Env> {
  private async internal() {}
  private static factory() {}
  private field = () => {};
  #trace() {}
}`);
    f.write(child, `import { Base as Parent } from "./base.js";
class Child extends Parent { private get hidden() { return 1; } }
class Other { private internal() {} }
class Worker extends WorkerEntrypoint { trace() {} }`);
    expect(f.check().filter(hit => hit.rule.startsWith("cloudflare-rpc-")).map(hit => [hit.path, hit.line, hit.rule]))
      .toEqual([[base, 3, "cloudflare-rpc-private"], [child, 2, "cloudflare-rpc-private"], [child, 4, "cloudflare-rpc-reserved"]]);
  });

  it("requires a runtime SDK or Blood dependency for each declared composition", () => {
    const f = fixture();
    f.update(manifest, data => { data.kind = "composed"; data.composes = ["mayotray.doc"]; });
    f.write(bloodManifest, blood("mayotray.calc").replace("caps: []", 'caps: []\n    test_deps: [Dep { name: "mayotray.doc" }]'));
    hasRule(f, "sdk-composition", manifest);
    f.write(bloodManifest, blood("mayotray.calc").replace("caps: []", 'caps: []\n    deps: [Dep { name: "mayotray.doc" }]'));
    expect(f.check().some(hit => hit.rule === "sdk-composition")).toBe(false);
  });

  it("rejects raw SDK Wasm compilation, but not the host ABI compiler or test fixtures", () => {
    const f = fixture();
    const host = "packages/host/src";
    f.write("packages/host/package.json", { name: "@mayotray/host", private: true, license: "MIT" });
    f.write(source, "export const compile = (bytes: ArrayBuffer) => new WebAssembly\n  .Module(bytes);\n");
    for (const file of [`${host}/build.ts`, `${host}/wasm-abi.ts`, `${calc}/test/load.ts`, `${host}/not-abi.ts`]) {
      f.write(file, 'export const compile = (bytes: ArrayBuffer) => new globalThis.WebAssembly["Module"](bytes);\n');
    }
    const hits = f.check().filter(hit => hit.rule === "sdk-wasm-module");
    expect(hits.map(hit => [hit.path, hit.line])).toEqual([[source, 1], [`${host}/not-abi.ts`, 1]]);
  });

  it("rejects void authorize methods and typed callbacks without examining callback arguments", () => {
    const f = fixture();
    const file = "packages/host/src/options.ts";
    f.write("packages/host/package.json", { name: "@mayotray/host", private: true, license: "MIT" });
    f.write(file, `type Decision = boolean | Promise<void>;
type Callback = (done: () => void) => Decision;
export interface Unsafe { authorize?: Callback }
export interface Method { authorize(): boolean | void }
export interface Safe { authorize(done: () => void): boolean | Promise<boolean> }
`);
    expect(f.check().filter(hit => hit.rule === "host-authorize-void").map(hit => hit.line)).toEqual([3, 4]);
  });

  it("rejects void authorizeOperation hooks and durable factories that spread an unbound store", () => {
    const f = fixture();
    const host = "packages/host/src/options.ts";
    f.write("packages/host/package.json", { name: "@mayotray/host", private: true, license: "MIT" });
    f.write(host, "export interface Unsafe { authorizeOperation?: () => boolean | void }\n");
    f.write(source, `import { createDurableHost } from "@mayotray/host";
const kit = { validateDiff: () => true };
export const open = (store: object) => createDurableHost({ ...store, kit });
`);
    const safe = `${calc}/src/safe.ts`;
    f.write(safe, `import { bindStore, createDurableHost } from "@mayotray/host";
const kit = { validateDiff: () => true };
export const open = (store: object) => createDurableHost({ ...bindStore(store), kit });
`);
    const hits = f.check();
    expect(hits.filter(hit => hit.rule === "host-authorize-void").map(hit => [hit.path, hit.line])).toEqual([[host, 1]]);
    expect(hits.filter(hit => hit.rule === "sdk-store-binding").map(hit => [hit.path, hit.line])).toEqual([[source, 3]]);
  });

  it("rejects unvalidated inline, bound and factory-produced durable kits", () => {
    const f = fixture();
    f.write(`${calc}/src/kits.ts`, `export const missing = () => ({ init() {} });
export const checked = () => ({ countDiff() { return 1 } });
`);
    f.write(source, `import { missing, checked } from "./kits.js";
declare function createDurableHost<T>(options: T): T;
const kit = { init() {} };
export const inline = createDurableHost({ kit: { init() {} } });
export const bound = createDurableHost({ kit });
export const factory = createDurableHost({ kit: missing() });
export const spread = createDurableHost({ kit: { ...checked(), init() {} } });
export const inlineSafe = createDurableHost({ kit: { validateDiff: () => true } });
`);
    expect(f.check().filter(hit => hit.rule === "sdk-durable-diff").map(hit => hit.line)).toEqual([4, 5, 6]);
  });

  it.each([
    ["repository", data => { delete data.repository; }],
    ["engines", data => { data.engines = {}; }],
    ["package.json", data => { delete data.exports["./package.json"]; }],
  ])("requires public package %s metadata", (field, mutate) => {
    const f = fixture();
    f.update(manifest, mutate);
    expect(hasRule(f, "pkg-public-contract", manifest).message).toContain(field === "engines" ? "engine" : field);
  });

  it("requires a usable default alongside import even in nested export conditions", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.exports["."] = { types: "./dist/index.d.ts", node: { import: "./dist/index.js" },
        default: "./dist/index.js" };
    });
    expect(hasRule(f, "pkg-export-default", manifest).message).toContain("without a default fallback");
    f.update(manifest, data => { data.exports["."].node.default = "./dist/index.js"; });
    expect(f.check().map(formatDiagnostic)).toEqual([]);
  });

  it.each([
    ["blood/mayotray_calc/probe.ts", "../../packages/calc/dist/index.js"],
    ["scripts/probe.mjs", "../packages/calc/dist/index.js"],
    ["examples/sample/test/probe.ts", "../../../packages/calc/dist/index.js"],
  ])("rejects private package reach-ins from %s", (file, target) => {
    const f = fixture();
    f.write(file, `export const hidden = import.meta.resolve("${target}");\nexport * from "@mayotray/calc";\n`);
    hasRule(f, "js-private-sibling", file, 1);
    expect(f.check().filter(hit => hit.path === file)).toHaveLength(1);
  });

  it("rejects copy-pasted Wasm builders but accepts wrappers over the shared builders", () => {
    const f = fixture();
    f.update(manifest, data => { data.scripts = { build: "node scripts/build-wasm.mjs && node scripts/build-csv-wasm.mjs" }; });
    const builder = `${calc}/scripts/build-wasm.mjs`;
    const lines = path => f.check().filter(hit => hit.rule === "wasm-shared-builder" && hit.path === path).map(hit => hit.line);
    const wrapper = `import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";
await buildWasm({ kit: "calc", artifacts: { "calc.wasm": "mayotray.calc_wasm" } });
`;
    const copied = `import { execFileSync } from "node:child_process";
execFileSync("blood", ["build", "mayotray.calc_wasm", "--target", "wasm32-unknown-unknown"]);
`;
    f.write(builder, copied);
    expect(lines(builder)).toEqual([1, 1, 2]);
    f.write(builder, wrapper + copied);
    expect(lines(builder)).toEqual([3, 4]);
    f.write(builder, wrapper.split("\n")[0] + "\nexport { buildWasm };\n");
    expect(lines(builder)).toEqual([1]);
    const renamed = `${calc}/scripts/compile.mjs`;
    f.write(renamed, "export const flags = ['--export-memory'];\n");
    expect(lines(renamed)).toEqual([1]);
    f.remove(renamed);
    f.write(`${calc}/scripts/build-csv-wasm.mjs`, 'import "../../../scripts/build-csv-wasm.mjs";\n');
    f.write(builder, wrapper);
    expect(f.check().map(formatDiagnostic)).toEqual([]);
  });

  it("requires one version across public packages, including host and CLI", () => {
    const f = fixture();
    const host = "packages/host/package.json";
    f.write(host, { ...publicMetadata, name: "@mayotray/host", version: "0.3.1", license: "MIT" });
    expect(hasRule(f, "pkg-version-uniform", host).fix).toContain("0.3.0");
    f.update(host, data => { data.private = true; });
    f.write("examples/demo/package.json", { name: "demo", version: "1.0.0", license: "MIT" });
    expect(f.check().some(hit => hit.rule === "pkg-version-uniform")).toBe(false);
    f.update(`${cli}/package.json`, data => { delete data.version; });
    hasRule(f, "pkg-version-uniform", `${cli}/package.json`);
  });

  it("catches a stale build label when the version is bumped", () => {
    const f = fixture();
    f.write(source, 'export const build = `@mayotray/calc@0.3.1`;\n');
    expect(hasRule(f, "sdk-build-version", source, 1).fix).toBe("Use @mayotray/calc@0.3.0.");
    f.update(manifest, data => { data.version = "0.3.1"; });
    expect(f.check().some(hit => hit.rule === "sdk-build-version")).toBe(false);
  });

  it("requires a CI invocation for each packed suite, not a comment or a different command", () => {
    const f = fixture();
    const workflow = ".github/workflows/ci.yml";
    f.update(manifest, data => { data.scripts = { "test:packed": "node verify.mjs", "test:packed:csv": "node csv.mjs" }; });
    f.write(workflow, `steps:
  # - run: pnpm --filter @mayotray/calc test:packed
  - name: Not a shell command
    description: |
      pnpm --filter @mayotray/calc test:packed
  - run: echo "pnpm --filter @mayotray/calc test:packed"
  - run: |
      pnpm --filter @mayotray/calc test:packed:csv
`);
    expect(f.check().filter(hit => hit.rule === "pkg-packed-ci").map(hit => hit.message))
      .toEqual(["@mayotray/calc test:packed is not run in .github/workflows/ci.yml"]);
    f.write(workflow, `${f.read(workflow)}  - run: pnpm --filter "@mayotray/calc" --fail-if-no-match run test:packed\n`);
    expect(f.check().map(formatDiagnostic)).toEqual([]);
  });
});

describe("Blood policies", () => {
  it.each([
    ["blood-spdx", text => text.replace("// SPDX-License-Identifier: MIT", "// SPDX-License-Identifier: BSD"), 1],
    ["blood-namespace", text => text.replace("mayotray.calc", "mayo.calc"), 3],
    ["blood-namespace", text => text.replace("mayotray.calc", "mayotray.unrelated"), 3],
    ["blood-namespace", text => text.replace("    name:", "    Dep { name:").replace('mayotray.calc"', 'mayotray.calc" }'), 1],
    ["blood-license-field", text => text.replace("    caps", '    license: "MIT"\n    caps'), 4],
    ["blood-caps", text => text.replace("caps: []", "caps: [.Fs]"), 4],
    ["blood-caps", text => text.replace("    caps: []\n", ""), 1],
    ["blood-export-memory", text => text.replace("    caps", '    ffi: Ffi { common: Link { ld_flags: ["--export-memory"] } }\n    caps'), 4],
    ["blood-forbidden-module", text => text.replace("    caps", '    deps: [Dep { name: "time", source: .Blood }]\n    caps'), 4],
  ])("rejects %s", (rule, mutate, line) => {
    const f = fixture();
    f.write(bloodManifest, mutate(f.read(bloodManifest)));
    hasRule(f, rule, bloodManifest, line);
  });

  it.each(["pkg/time", "pkg/tls", "pkg/jwt", "pkg/bls", "pkg/kzg", "pkg/merkle", "pkg/secp256k1", "http/tls",
    "bsqlite", "sql", "sql.sqlite", "pkg/pg"])(
    "rejects Blood dependency %s", dependency => {
      const f = fixture();
      f.write(bloodManifest, f.read(bloodManifest).replace("    caps", `    test_deps: [Dep { name: "${dependency}", source: .Blood }]\n    caps`));
      hasRule(f, "blood-forbidden-module", bloodManifest, 4);
    },
  );

  it.each(["std . crypto . key", "std.hash.Blake3", "std.hash.blake3_hash(input)", "tls.context", '"${std.crypto.key}"'])(
    "rejects Blood reference %s including in tests", ref => {
      const f = fixture();
      const path = `${core}/calc_test.blood`;
      f.write(path, `// Pure source\npub fn calculate() { let forbidden = ${ref} }\n`);
      hasRule(f, "blood-forbidden-module", path, 2);
    },
  );

  it("allows only the native Sheet peer capability and ignores comment examples", () => {
    const f = fixture();
    const peer = "blood/mayotray_sheet_peer/package.blood";
    f.write(peer, blood("mayotray.sheet_peer").replace("caps: []", 'entry: "mayotray.sheet_peer.main"\n    caps: [.Stdio]'));
    f.write(`${core}/calc.blood`, "// std.crypto.secret, pkg/time, example-consumer\npub fn honest() { std.time.month_short(1) }\n");
    expect(f.check()).toEqual([]);
    f.write(peer, f.read(peer).replace(".Stdio", ".Stdio, .Fs"));
    hasRule(f, "blood-caps", peer, 5);
    f.remove(bloodManifest);
    hasRule(f, "blood-manifest", bloodManifest, 1);
  });

  it("rejects production ambient services even with empty manifest caps", () => {
    const f = fixture();
    const file = `${core}_wasm/wrapper.blood`;
    f.write(file, "\npub fn ambient() { std.sys.Fs.read_text(\"data\") }\n");
    hasRule(f, "blood-ambient", file, 2);
  });

  it.each(["video", "video_wasm"])("keeps %s time exact and renderer commands outside Blood", name => {
    const f = fixture();
    const dir = `blood/mayotray_${name}`;
    f.write(`${dir}/package.blood`, blood(`mayotray.${name}`));
    const file = `${dir}/plan.blood`;
    f.write(file, `// ffmpeg and f64 belong outside the core
pub fn ticks(seconds: f64) {}
priv const command: str = r#"ffmpeg"#
priv const filter: str = "-filter_complex"
`);
    expect(f.check().filter(item => item.path === file).map(({ rule, line }) => [rule, line])).toEqual([
      ["blood-video-time", 2], ["blood-video-renderer", 3], ["blood-video-renderer", 4],
    ]);
  });

  it.each(["#", "##", "#######"])("scans real calls after a raw string delimited with %s", hashes => {
    const f = fixture();
    const file = `${core}/raw.blood`;
    f.write(file, [
      `priv const fixture: str = r${hashes}"foo "bar // not a comment`,
      `std.sys.Env.get("fake") and \${std.crypto.key}"${hashes}`,
      'pub fn probe() { let _ = std.crypto.key; let y = "x" }',
      'pub fn ambient() { let _ = std.sys.Fs.read("data"); let y = "x" }',
    ].join("\n"));
    expect(f.check().filter(item => item.path === file).map(({ rule, line }) => [rule, line])).toEqual([
      ["blood-forbidden-module", 3], ["blood-ambient", 4],
    ]);
  });

  it("handles a shorter raw-string closing delimiter and the no-hash form", () => {
    const f = fixture();
    const file = `${core}/raw.blood`;
    f.write(file, 'priv const a: str = r##"literal "# std.crypto.key "##\n' +
      'priv const b: str = r"trailing backslash \\"\n' +
      'pub fn probe() { let _ = std.sys.Clock.now(); let y = "x" }\n');
    expect(f.check().filter(item => item.path === file).map(({ rule, line }) => [rule, line])).toEqual([
      ["blood-ambient", 3],
    ]);
  });

  it("requires a namespaced manifest and scans sources outside mayotray_* directories", () => {
    const f = fixture();
    const manifest = "blood/helper/package.blood";
    const file = "blood/helper/nested/source.blood";
    f.write(file, 'pub fn probe() { let _ = std.sys.Fs.read("data") }\n');
    f.write("blood/helper/nested/probe_tests.blood", "test \"fixture\" { std.sys.Clock.now() }\n");
    const signature = () => f.check().filter(item => item.path.startsWith("blood/helper/")).map(({ path, rule }) => [path, rule]);
    expect(signature()).toEqual([[file, "blood-ambient"], [manifest, "blood-manifest"], [manifest, "blood-namespace"]]);
    f.write(manifest, blood("mayotray.helper").replace("caps: []", "caps: [.Fs]"));
    expect(signature()).toEqual([[file, "blood-ambient"], [manifest, "blood-namespace"], [manifest, "blood-caps"]]);
  });

  it.each(["cloudflare", "workerd", "durable_object", "ProviderSdk", "host-runtime"])(
    "rejects %s leakage into Blood and standalone SDKs", term => {
      const f = fixture();
      const bloodFile = `${core}/calc.blood`;
      f.write(bloodFile, `pub fn portable() { let name = "${term}" }\n`);
      f.write(source, `export const vendor = "${term}";\n`);
      hasRule(f, "host-neutral", bloodFile, 1);
      hasRule(f, "host-neutral", source, 1);
    },
  );
});

describe("workspace boundaries", () => {
  it("requires public SDK dependencies to advance with the release", () => {
    const f = fixture();
    const path = `${cli}/package.json`;
    f.update(path, data => { data.dependencies["@mayotray/calc"] = "^0.2.0"; });
    hasRule(f, "pkg-workspace-range", path);
  });

  it("rejects imports of browser-blocked aliases even without a /node suffix", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.exports["./sqlite"] = { types: "./dist/node.d.ts", browser: null, node: "./dist/node.js", default: null };
    });
    f.write(source, 'export * from "@mayotray/calc/sqlite";\n');
    hasRule(f, "js-browser-node", source, 1);
  });

  it("exempts a node import condition only when browsers get a checked default", () => {
    const f = fixture();
    const conditional = `${calc}/src/context-node.ts`;
    const fallback = `${calc}/src/context.ts`;
    const condition = value => f.update(manifest, data => {
      data.imports = { "#context": { node: "./dist/context-node.js", default: value } };
    });
    f.write(conditional, 'export { AsyncLocalStorage } from "node:async_hooks";\n');
    f.write(fallback, "export const AsyncLocalStorage = undefined;\n");
    f.write(source, 'export * from "#context";\n');
    hasRule(f, "js-browser-node", conditional, 1);
    condition(null);
    hasRule(f, "js-browser-node", conditional, 1);
    condition("./dist/context.js");
    expect(f.check()).toEqual([]);
    f.write(source, 'export * from "./context-node.js";\n');
    hasRule(f, "js-browser-node", source, 1);
    f.write(source, 'export * from "#context";\n');
    f.write(fallback, "export const AsyncLocalStorage = process.argv;\n");
    hasRule(f, "js-browser-node", fallback, 1);
  });

  it("rejects mayotray dev dependencies in the root manifest", () => {
    const f = fixture();
    f.write("package.json", { devDependencies: { vitest: "^5.0.0", "@mayotray/calc": "workspace:*" }, license: "MIT" });
    hasRule(f, "pkg-root-sdk-dependency", "package.json", 4);
    f.write("package.json", { devDependencies: { vitest: "^5.0.0" }, license: "MIT" });
    expect(f.check()).toEqual([]);
  });

  it.each([
    ["src", 'export { one } from "@mayotray/calc";'],
    ["test", 'export const load = () => import("@mayotray/calc/node");'],
    ["test", 'export type One = typeof import("@mayotray/calc").one;'],
    ["test", 'import "@mayotray/calc";'],
    ["test", 'export const load = (name: string) => import(`@mayotray/${name}`);'],
  ])("rejects an undeclared SDK reference in %s: %s", (dir, code) => {
    const f = fixture();
    const consumer = "packages/example-consumer";
    f.write(`${consumer}/package.json`, { private: true, license: "MIT", name: "@mayotray/example-consumer" });
    f.write(`${consumer}/${dir}/probe.ts`, `// check nested references\n${code}\n`);
    hasRule(f, "js-undeclared-sdk-dependency", `${consumer}/${dir}/probe.ts`, 2);
  });

  it.each(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])(
    "accepts declared package subpaths via %s and self-imports", field => {
      const f = fixture();
      const consumer = "packages/example-consumer";
      f.write(`${consumer}/package.json`, {
        private: true, license: "MIT", name: "@mayotray/example-consumer", [field]: { "@mayotray/calc": "workspace:*" },
      });
      f.write(`${consumer}/test/nested/probe.ts`, 'import "@mayotray/calc/node";\n');
      f.write(`${calc}/test/probe.ts`, 'import "@mayotray/calc";\n');
      expect(f.check()).toEqual([]);
    },
  );

  it.each([
    ['import { execFileSync } from "node:child_process";', 'execFileSync("blood", ["build", "calc", "--target", "wasm32-unknown-unknown"]);'],
    ['import { execFile as run } from "node:child_process";', 'run("blood", ["build", "calc", "--target=wasm32-unknown-unknown"]);'],
    ['import * as cp from "node:child_process";', 'cp["execFileSync"]("blood", ["build", "calc", "--target", runtime]);'],
    ['import { execFileSync } from "node:child_process";', 'execFileSync("blood", args);'],
  ])("rejects Blood Wasm or unchecked argument builds: %s %s", (importLine, call) => {
    const f = fixture();
    const path = `${calc}/test/nested/probe.ts`;
    f.write(path, `${importLine}\n${call}\n`);
    hasRule(f, "wasm-test-build", path, 2);
  });

  it("allows the native oracle and unrelated subprocesses", () => {
    const f = fixture();
    f.write(`${calc}/test/probe.ts`, `import { execFileSync } from "node:child_process";
export function native(entry: string, output: string) {
  execFileSync("blood", ["pkg", "fetch"]);
  execFileSync("blood", ["build", entry, "--release", "-o", output]);
  execFileSync(output, []);
}
`);
    expect(f.check()).toEqual([]);
  });
});

describe("JavaScript and TypeScript source", () => {
  it.each([
    "export const url = new URL('./wasm/calc.wasm', import.meta.url);",
    "export const url = import.meta.url ? new URL('./wasm/calc.wasm', import.meta.url) : undefined;",
    "export const url = (() => new URL('./wasm/calc.wasm', import.meta.url))();",
    "export const url = new globalThis['URL']('./wasm/calc.wasm', import.meta['url'] as string);",
    "export class Calc { static url = new URL('./wasm/calc.wasm', import.meta.url); }",
    "try { new URL('./wasm/calc.wasm', import.meta.url); } catch (error) { throw error; }",
  ])("rejects unsafe module URL initialization: %s", code => {
    const f = fixture();
    const path = `${calc}/src/internal/asset.ts`;
    f.write(path, `// Even private modules can be evaluated by a public entrypoint.\n${code}\n`);
    hasRule(f, "js-browser-import-meta-url", path, 2);
  });

  it("allows caught and deferred URL resolution and exempts the /node loader", () => {
    const f = fixture();
    f.write(source, `
export const url = (() => {
  try { return new URL('./wasm/calc.wasm', import.meta.url); } catch { return undefined; }
})();
export const resolveAsset = () => new URL('./wasm/calc.wasm', import.meta.url);
export class Calc { url = new URL('./wasm/calc.wasm', import.meta.url); }
export const comment = "new URL('./wasm/calc.wasm', import.meta.url)";
`);
    f.write(`${calc}/src/node.ts`, "export const url = new URL('./wasm/calc.wasm', import.meta.url);\n");
    expect(f.check()).toEqual([]);
  });

  it.each([
    "export { readFile } from 'node:fs/promises';",
    "export const lazy = () => import('fs/promises');",
    "export const load = () => import.meta.resolve('path');",
    '/// <reference types="node" />',
    "export type Stat = import('node:fs').Stats;",
    "import fs = require('fs'); export { fs };",
    "export const p = process.env.NODE_ENV;",
    "export const p = typeof Buffer;",
    "export const p = __dirname;",
    "export const p = __filename;",
    "export const p = require('x');",
    "export const p = globalThis?.['Buffer'];",
    "export const { process: p } = globalThis;",
    "export const p = globalThis.process;",
    "export { readFile } from '../node.js';",
    "export { invocation } from '@mayotray/calc/testing';",
  ])("rejects Node in browser sources: %s", code => {
    const f = fixture();
    const path = `${calc}/src/lazy/child.ts`;
    f.write(path, `// The SDK need not import this file for it to be checked.\n${code}\n`);
    hasRule(f, "js-browser-node", path, 2);
  });

  it("distinguishes non-ambient bindings, Node/testing exports, generated files and host exceptions", () => {
    const f = fixture();
    f.write(source, 'export const object = (process: string) => ({ process, Buffer: "browser" });\n');
    f.write(`${calc}/dist/index.js`, "process.exit(999);\n");
    f.write(`${cli}/src/main.ts`, "console.log(process.env);\n");
    f.write("examples/demo/src/cli.ts", "console.log('cloudflare');\n");
    f.write("packages/cloudflare/package.json", { private: true, license: "MIT", name: "@mayotray/cloudflare" });
    f.write("packages/cloudflare/src/index.ts", "export const cloud = process.env.cloud;\n");
    f.write("packages/stress-tear/package.json", { private: true, license: "MIT", name: "@mayotray/stress-tear" });
    f.write("packages/stress-tear/src/index.ts", "export const host = 'example-consumer/workerd';\n");
    expect(f.check()).toEqual([]);
    f.update(manifest, data => { data.exports["."] = exportsAt("node"); });
    hasRule(f, "js-browser-node", `${calc}/src/node.ts`, 1);
  });

  it.each([
    ["js-private-sibling", "test", 'export * from "../../cli/src/registry.js";'],
    ["js-private-sibling", "scripts", 'export const asset = new URL("../../cli/package.json", import.meta.url);'],
    ["js-private-sibling", "src", '/// <reference path="../../cli/src/registry.ts" />'],
    ["js-private-export", "test", 'export const unresolved = () => import("@mayotray/calc/dist/index.js");'],
    ["js-private-export", "src", 'export type Secret = import("@mayotray/calc/secret").T;'],
    ["js-browser-dynamic", "src", "export const lazy = (name: string) => import(name);"],
    ["js-debugger", "test", "debugger;"],
    ["js-console-log", "src", "globalThis.console?.['log']('noise');"],
    ["js-ts-suppression", "src", "// @ts-ignore\nexport const one = 1;"],
    ["js-ts-suppression", "test", "/*\n * @ts-nocheck\n */\nexport const one = 1;"],
    ["js-syntax", "src", "export const = ;"],
    ["js-no-unused-vars", "test", "export const one = 1;\nconst unused = 2;"],
    ["js-no-unused-vars", "test", "import { one } from '../src/index.js';\nexport const used = true;"],
    ["js-no-unreachable", "test", "export function answer() { return 42; throw new Error(); }"],
    ["js-no-dupe-keys", "test", "export const bad = { key: 1, key: 2 };"],
    ["js-no-self-compare", "test", "export const bad = (a: unknown) => a === a;"],
    ["js-no-compare-neg-zero", "test", "export const bad = (a: number) => a === -0;"],
    ["js-use-isnan", "test", "export const bad = (a: number) => a === NaN;"],
    ["js-valid-typeof", "test", "export const bad = (a: unknown) => typeof a === 'strnig';"],
    ["js-no-async-promise-executor", "test", "export const bad = new Promise(async resolve => resolve(1));"],
  ])("rejects %s in %s", (rule, dir, code) => {
    const f = fixture();
    const file = `${calc}/${dir}/planted.ts`;
    f.write(file, code);
    hasRule(f, rule, file);
  });

  it("allows public asset exports, TS expected errors and examples mentioning directives as data", () => {
    const f = fixture();
    f.write(`${calc}/test/load.ts`, `
const data = import.meta.resolve("@mayotray/calc/data/a.json");
export { data };
// @ts-expect-error: negative fixture
export const invalid: number = "@ts-nocheck";
`);
    expect(f.check()).toEqual([]);
  });
});

describe("package and interface completeness", () => {
  it("requires a description and an explicit default even for Node-only exports", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.description = "  ";
      data.exports["./node"] = { types: "./dist/node.d.ts", node: "./dist/node.js" };
    });
    hasRule(f, "pkg-description", manifest);
    hasRule(f, "pkg-export-default", manifest);
    f.update(manifest, data => {
      data.description = "A calculator";
      data.exports["./node"].default = null;
    });
    expect(f.check()).toEqual([]);
  });

  it("locks both consumer gates after build and the manifest before eager V8", () => {
    const f = fixture();
    const workflow = ".github/workflows/ci.yml";
    f.write("package.json", readFileSync(join(workspaceRoot, "package.json"), "utf8"));
    for (const name of ["consumer-dts", "eager-v8"]) f.write(`scripts/verify-${name}.mjs`, "export const verify = true;");
    f.write(workflow, "- run: pnpm verify:eager-v8\n- run: pnpm build\n- run: pnpm wasm:manifest\n# - run: pnpm verify:consumer-dts\n");
    expect(f.check().filter(hit => hit.rule === "post-build-ci")).toHaveLength(2);
    f.write(workflow, "- run: pnpm build\n- run: pnpm verify:consumer-dts\n- run: pnpm wasm:manifest\n- run: pnpm verify:eager-v8\n");
    expect(f.check()).toEqual([]);
  });

  it("scans published root JS, directory and glob entries as SDK source", () => {
    const f = fixture();
    f.update(manifest, data => { data.files = ["tools.json", "entry.js", "assets", "lib/*.mjs"]; });
    for (const file of ["entry.js", "assets/sub/index.cjs", "lib/main.mjs", "unpublished.js"]) {
      f.write(`${calc}/${file}`, file.endsWith(".cjs") ? "module.exports = process.version;\n" : "export const version = process.version;\n");
    }
    expect(f.check().filter(hit => hit.rule === "js-browser-node").map(hit => hit.path))
      .toEqual([`${calc}/assets/sub/index.cjs`, `${calc}/entry.js`, `${calc}/lib/main.mjs`]);
  });

  it("traces scripts from root and package commands, including helpers but not dead cycles", () => {
    const f = fixture();
    f.write("package.json", { ...publicMetadata, license: "MIT", scripts: { verify: `node ${calc}/scripts/root.mjs` } });
    f.write(`${calc}/scripts/root.mjs`, 'import "./helper.mjs";');
    f.write(`${calc}/scripts/helper.mjs`, "export const ok = true;");
    f.write(`${calc}/scripts/verify.mjs`, 'import "./other.mjs";');
    f.write(`${calc}/scripts/other.mjs`, 'import "./verify.mjs";');
    expect(f.check().filter(hit => hit.rule === "pkg-orphan-scripts").map(hit => hit.path))
      .toEqual([`${calc}/scripts/other.mjs`, `${calc}/scripts/verify.mjs`]);
    f.update(manifest, data => { data.scripts = { verify: "node scripts/verify.mjs" }; });
    expect(f.check()).toEqual([]);
  });

  it("requires both the Wasm notice and its files entry", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.exports["./wasm/*.wasm"] = { types: "./dist/index.d.ts", default: "./dist/wasm/*.wasm" };
      data.files = ["dist", "tools.json", "NOTICE"];
    });
    hasRule(f, "wasm-notice-complete", manifest);
    f.write(`${calc}/NOTICE`, "Third-party terms");
    f.update(manifest, data => { data.files.pop(); });
    hasRule(f, "wasm-notice-complete", manifest);
    f.update(manifest, data => { data.files.push("NOTICE"); });
    expect(f.check().some(hit => hit.rule === "wasm-notice-complete")).toBe(false);
  });

  it("follows production build inputs and lock dependencies, not test-only deps or ghost notices", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.exports["./wasm/*.wasm"] = { types: "./dist/index.d.ts", default: "./dist/wasm/*.wasm" };
      data.files = ["dist", "NOTICE", "NOTICE-missing"];
      data.scripts = { build: "pnpm run build:wasm", "build:wasm": "node scripts/wasm.mjs" };
    });
    f.write(`${calc}/scripts/wasm.mjs`, 'await buildWasm({ artifacts: { "calc.wasm": "mayotray.calc_wasm" } });');
    f.write(`${core}_wasm/package.blood`, blood("mayotray.calc_wasm").replace("    caps:", `
    deps: [Dep { name: "mayotray.calc" }]
    caps:`));
    f.write(bloodManifest, blood("mayotray.calc").replace("    caps:", `
    test_deps: [Dep { name: "verify", source: .Blood }]
    deps: [Dep { source: .Blood, name: "md" }]
    caps:`));
    f.write("package.lock", `Lock { deps: [
      LockedDep { name: "md", path: "pkg/md", deps: ["ansi"] }
      LockedDep { name: "ansi", path: "pkg/ansi" }
      LockedDep { name: "verify", path: "pkg/verify", test_only: true }
    ] }\n`);
    f.write("blood/NOTICE-runtime", "Runtime terms\n");
    const source = `${calc}/NOTICE`;
    f.write(source, "pkg/md\n");
    expect(hasRule(f, "wasm-notice-deps", source).message).toBe("Missing Blood credits: pkg/ansi");
    expect(hasRule(f, "wasm-notice-complete", manifest).message).toContain("NOTICE-missing");
    f.write(source, "pkg/md, pkg/ansi\n");
    f.update(manifest, data => { data.files = ["dist/*.js", "NOTICE"]; });
    expect(hasRule(f, "wasm-notice-complete", manifest).message).toContain("dist/wasm/NOTICE-runtime");
    f.update(manifest, data => { data.files = ["dist", "NOTICE"]; });
    expect(f.check().filter(hit => hit.rule.startsWith("wasm-notice-"))).toEqual([]);
  });

  it("finds a new interchange export without a catalog or files entry", () => {
    const f = fixture();
    f.write(`${calc}/src/example.ts`, "export const importExample = value => value;");
    f.update(manifest, data => { data.exports["./example"] = exportsAt("example"); });
    hasRule(f, "interchange-catalog-sync", manifest);
    hasRule(f, "tools-missing", `${calc}/example/tools.json`);
    f.write(`${calc}/example/tools.json`, tools().map(tool => ({ ...tool, name: "mayotray.calc.example.importExample" })));
    f.update(manifest, data => { data.exports["./example/tools.json"] = "./example/tools.json"; });
    for (const path of catalogs) f.write(path, `${f.read(path)}@mayotray/calc/example\n`);
    expect(f.check()).toEqual([]);
  });

  it("keeps both catalogs in sync with public packages, codecs and the stated count", () => {
    const f = fixture();
    const messages = path => f.check().filter(hit => hit.rule === "docs-catalog-sync" && hit.path === path).map(hit => hit.message);
    f.update(manifest, data => { data.exports["./example/tools.json"] = "./example/tools.json";
      data.exports["./example"] = exportsAt("example"); });
    for (const path of catalogs) {
      const listed = f.read(path);
      const missing = "Public codec @mayotray/calc/example is not listed";
      expect(messages(path)).toEqual([missing]);
      f.write(path, `${listed}@mayotray/calc/example/tools.json @mayotray/calc/example-two\n`);
      expect(messages(path)).toEqual([missing]);
      f.write(path, `${listed}@mayotray/calc/example\n`);
      expect(messages(path)).toEqual([]);
      f.write(path, "\n3 public packages: @mayotray/calculator @mayotray/calc/example @mayotray/cli\n");
      expect(messages(path)).toEqual(["Public package @mayotray/calc is not listed",
        "States 3 public packages, but the workspace has 2"]);
      f.remove(path);
      expect(messages(path)).toHaveLength(3);
    }
  });

  it("lists the renderer subpaths that have no tool catalog", () => {
    const f = fixture();
    f.write("packages/video/package.json", { ...JSON.parse(f.read(manifest)), name: "@mayotray/video",
      exports: { ".": exportsAt("index"), "./ffmpeg": exportsAt("ffmpeg") } });
    expect(f.check().filter(hit => hit.rule === "docs-catalog-sync").map(hit => hit.message))
      .toContain("Public codec @mayotray/video/ffmpeg is not listed");
  });

  it("requires an install command naming the package itself", () => {
    const f = fixture();
    const path = `${calc}/README.md`;
    f.write(path, readme.replace("npm install @mayotray/calc", "npm install"));
    hasRule(f, "docs-catalog-sync", path);
    f.write(path, readme.replace("npm install", "pnpm add"));
    expect(f.check()).toEqual([]);
  });

  it("requires a preceding file: refusal for the exact SQLite constructor argument", () => {
    const f = fixture();
    const file = "packages/host/src/sqlite.ts";
    f.write("packages/host/package.json", { name: "@mayotray/host", private: true, license: "MIT" });
    const guard = 'if (path.startsWith("file:")) throw new Error("InvalidPath");';
    const open = "return new DatabaseSync(path);";
    for (const invalid of [`/* ${guard} */ ${open}`, `${open} ${guard}`, `${guard.replace("path", "other")} ${open}`,
      `if (ok) { ${guard} } ${open}`]) {
      f.write(file, `export function store(path, other, ok) { ${invalid} }`);
      hasRule(f, "sqlite-uri-guard", file);
    }
    f.write(file, `export function store(path) { ${guard} ${open} }`);
    expect(f.check()).toEqual([]);
  });

  it("checks each code point in its own function before use, including short circuits", () => {
    const f = fixture();
    f.write(source, `export function read(n, m) {
  check(n <= 0x10ffff && String.fromCodePoint(n));
  String.fromCodePoint(n, m);
  return () => String.fromCodePoint(n);
}
export function other(n) {
  String.fromCodePoint(n);
  if (n > 0x10ffff) throw new Error();
  return String.fromCodePoint(n);
}`);
    expect(f.check().filter(hit => hit.rule === "xml-codepoint-guard").map(hit => hit.line)).toEqual([3, 4, 7]);
  });

  it("compares ISO 4217 exceptions and default minor units across both interchange tables", () => {
    const f = fixture();
    const ledger = "packages/ledger/src/interchange.ts";
    const reconcile = "packages/reconcile/src/statement.ts";
    for (const dir of ["ledger", "reconcile"]) {
      f.write(`packages/${dir}/package.json`, { private: true, license: "MIT" });
    }
    for (const file of [ledger, reconcile]) f.write(file, readFileSync(join(workspaceRoot, file), "utf8"));
    const original = f.read(ledger);
    const errors = () => f.check().filter(hit => hit.rule === "iso4217-currency-parity");
    expect(errors()).toEqual([]);
    for (const [before, after, currency] of [[" UYI", "", "UYI"], ["KWD", "USD", "KWD"], ["UYW", "EUR", "EUR"]]) {
      f.write(ledger, original.replace(before, after));
      expect(errors().some(hit => hit.message.includes(currency))).toBe(true);
    }
  });

  it.each(["package.json", "examples/demo/package.json", "packages/stress-tear/package.json"])(
    "checks MIT and typed Wasm even in private %s", file => {
      const f = fixture();
      const key = "./wasm/codec.wasm";
      const target = "./dist/wasm/codec.wasm";
      f.write(file, { private: true, exports: { [key]: target } });
      hasRule(f, "pkg-license", file);
      hasRule(f, "pkg-export-types", file);
      f.write(join(dirname(file), "wasm-module.d.ts"), "declare const mod: WebAssembly.Module;\nexport default mod;\n");
      f.write(file, { private: true, license: "MIT", exports: { [key]: { types: "./wasm-module.d.ts", default: target } } });
      expect(f.check()).toEqual([]);
    },
  );

  it("requires declarations before every wildcard and conditional Wasm target", () => {
    const f = fixture();
    f.update(manifest, data => {
      data.exports["./wasm/*.wasm"] = { browser: "./dist/wasm/*.wasm", types: "./dist/index.d.ts", default: "./dist/wasm/*.wasm" };
      data.exports["./codec"] = { worker: { default: "./dist/codec.wasm" } };
      data.exports["./hidden.wasm"] = null;
    });
    expect(f.check().filter(hit => hit.rule === "pkg-export-types").map(hit => hit.message.split(" ")[0]))
      .toEqual(["./wasm/*.wasm", "./codec"]);
  });

  it("checks the release stager against new package notices without a Wasm build", () => {
    const f = fixture();
    const script = "scripts/wasm-manifest.mjs";
    const source = `${calc}/NOTICE`;
    const canonical = ["blood/mayotray_sheet/NOTICE", "blood/mayotray_sheet/zone-data/NOTICE",
      "blood/mayotray_calendar/zone-data/NOTICE", "blood/NOTICE-runtime"];
    f.write("package.json", readFileSync(join(workspaceRoot, "package.json"), "utf8"));
    for (const file of canonical) f.write(file, "Original terms\n");
    for (const kit of ["calendar", "sheet"]) f.write(`blood/mayotray_${kit}/package.blood`, blood(`mayotray.${kit}`));
    f.write("scripts/wasm-notices.mjs", readFileSync(join(workspaceRoot, "scripts/wasm-notices.mjs"), "utf8"));
    f.write(source, "Original terms\n");
    f.write(`${calc}/NOTICE-data`, "Data terms\n");
    f.write("packages/extra/NOTICE", "Other terms\n");
    f.write(script, readFileSync(join(workspaceRoot, script), "utf8"));
    expect(f.check()).toEqual([]);
    f.write(script, `import { writeFileSync } from "node:fs";
export function stageAssets(manifest, directory) {
  writeFileSync(directory + "/NOTICE-calc", "Wrong terms");
}`);
    expect(f.check().filter(hit => hit.rule === "wasm-release-notice").map(hit => hit.path))
      .toEqual(["LICENSE", ...canonical.sort(), source, `${calc}/NOTICE-data`, "packages/extra/NOTICE"]);
  });

  it.each([
    ["pkg-manifest", data => { data.private = "true"; }],
    ["pkg-name", data => { data.name = "@mayotray/wrong"; }],
    ["pkg-license", data => { data.license = "BSD"; }],
    ["pkg-kind", data => { delete data.kind; }],
    ["pkg-exports", data => { delete data.exports["."]; }],
    ["pkg-exports", data => { data.exports["./bad"] = "./dist/../private.js"; }],
    ["pkg-exports", data => { data.exports["./bad"] = "./dist/%2e%2e/private.js"; }],
    ["pkg-export-types", data => { delete data.exports["."].types; }],
    ["pkg-export-types", data => { data.exports["."] = { browser: "./dist/index.js", types: "./dist/index.d.ts" }; }],
    ["pkg-export-types", data => { data.exports["."].types = "./dist/index.json"; }],
    ["pkg-export-source", data => { data.exports["."].default = "./dist/nonexistent.js"; }],
    ["pkg-node-loader", data => { delete data.exports["./node"]; }],
    ["pkg-composes", data => { data.kind = "composed"; }],
    ["pkg-composes", data => { data.kind = "composed"; data.composes = ["mayotray.calc", "mayotray.missing"]; }],
    ["pkg-mcp", data => { data.dependencies = { "@modelcontextprotocol/sdk": "1.0.0" }; }],
    ["pkg-mcp", data => { data.optionalDependencies = { helper: "npm:fastmcp@1.0.0" }; }],
    ["pkg-mcp", data => { data.peerDependencies = { "mcp-server-local": "*" }; }],
    ["tools-export", data => { data.files = ["dist"]; }],
  ])("rejects manifest violation %s", (rule, mutate) => {
    const f = fixture();
    f.update(manifest, mutate);
    hasRule(f, rule, manifest);
  });

  it.each([
    ["pkg-mit-text", `${calc}/LICENSE`, "MIT License\nCopyright (c) 2026 Name\n"],
    ["pkg-trust-boundary", `${calc}/README.md`, ""],
    ["pkg-blood-install", `${calc}/README.md`, readme.replace(`--path ${core} --name mayotray.calc`, `--name mayotray.calc --path ${core}`)],
    ["pkg-cli-registry", `${cli}/src/registry.ts`, 'export const engines = { other: "calc" };\n'],
  ])("rejects broken contract %s", (rule, file, data) => {
    const f = fixture();
    f.write(file, data);
    hasRule(f, rule, rule === "pkg-cli-registry" ? manifest : file);
  });

  it.each([
    ["link", "proof", "createLink"],
    ["palette", "coordinates", "createPalette"],
    ["timetravel", "coordinates", "createTimeTravel"],
  ])("requires a CLI journal adapter for %s even when it has a separate handler", (kit, file, factory) => {
    const f = fixture();
    const name = `@mayotray/${kit}`;
    const path = `packages/${kit}/package.json`;
    f.write(path, { ...JSON.parse(f.read(manifest)), name });
    f.update(`${cli}/package.json`, pkg => { pkg.dependencies[name] = "workspace:^"; });
    f.write(`${cli}/src/${file}.ts`, `import { ${factory} } from "${name}";\nexport const kit = ${factory}();\n`);
    hasRule(f, "pkg-cli-registry", path);
    f.write(`${cli}/src/registry.ts`, `const adapter = () => 1;\nexport const engines = { calc: adapter(), ${kit}: adapter() };\n`);
    expect(f.check().some(hit => hit.rule === "pkg-cli-registry")).toBe(false);
  });

  it("requires the Blood and Wasm pair", () => {
    const f = fixture();
    f.remove(`${core}_wasm/package.blood`);
    hasRule(f, "pkg-blood-pair", manifest);
  });

  it.each(["sheet", "table"])("requires %s to expose the shared CSV engine, loader and catalog", dir => {
    const f = fixture();
    const path = `packages/${dir}/package.json`;
    f.write(path, { name: `@mayotray/${dir}`, license: "MIT", kind: "primitive", files: ["csv/tools.json"], exports: {
      ".": exportsAt("index"), "./node": exportsAt("node"),
    } });
    f.write("blood/mayotray_csv/package.blood", blood("mayotray.csv"));
    hasRule(f, "tools-missing", `packages/${dir}/csv/tools.json`);
    expect(f.check().filter(item => item.path === path).map(item => item.message)).toEqual(expect.arrayContaining([
      "Missing shared CSV engine package mayotray_csv_wasm", "Missing ./csv JavaScript export", "Missing ./csv/node JavaScript loader export",
    ]));
  });

  it("reports the line of invalid JSON rather than crashing", () => {
    const f = fixture();
    f.write(manifest, '{\n  "kind": !\n}\n');
    hasRule(f, "json-syntax", manifest, 2);
  });

  it("requires tool catalogs for domains, Host, and explicit XLSX/ICS paths", () => {
    const f = fixture();
    f.remove(descriptor);
    f.write("packages/host/package.json", { name: "@mayotray/host", license: "MIT", exports: { ".": exportsAt("index") } });
    f.write("packages/calendar/package.json", { name: "@mayotray/calendar", license: "MIT", kind: "primitive",
      exports: { "./ics": exportsAt("ics") } });
    f.write("packages/sheet/package.json", { name: "@mayotray/sheet", license: "MIT", kind: "primitive",
      exports: { "./xlsx": exportsAt("xlsx"), "./csv": exportsAt("csv") } });
    const missing = f.check().filter(item => item.rule === "tools-missing").map(item => item.path);
    expect(missing).toEqual(["packages/calc/tools.json", "packages/calendar/ics/tools.json", "packages/calendar/tools.json",
      "packages/host/tools.json", "packages/sheet/csv/tools.json", "packages/sheet/tools.json", "packages/sheet/xlsx/tools.json"]);
  });
});

describe("tool descriptor validation", () => {
  it("requires the Word catalog even if both the file and its export disappear", () => {
    const f = fixture();
    f.write("packages/doc/package.json", { name: "@mayotray/doc", license: "MIT", kind: "primitive",
      exports: { "./docx": exportsAt("docx") } });
    hasRule(f, "tools-missing", "packages/doc/docx/tools.json");
  });

  it.each([["slides", "pptx"], ["pipeline", "n8n"]])("requires the %s/%s catalog and its exact export", (dir, codec) => {
    const f = fixture();
    const pkg = `packages/${dir}/package.json`;
    const catalog = `packages/${dir}/${codec}/tools.json`;
    const subpath = `./${codec}/tools.json`;
    f.write(pkg, { name: `@mayotray/${dir}`, license: "MIT", kind: "primitive", exports: { [`./${codec}`]: exportsAt(codec) } });
    hasRule(f, "tools-missing", catalog);
    f.write(catalog, tools().map(tool => ({ ...tool, name: `mayotray.${dir}.${codec}.inspect` })));
    hasRule(f, "tools-export", pkg);
    f.update(pkg, data => { data.exports[subpath] = { import: "./tools.json", default: subpath }; });
    hasRule(f, "tools-export", pkg);
    f.update(pkg, data => { data.exports[subpath] = subpath; });
    expect(f.check().filter(hit => hit.path === catalog || hit.path === pkg && hit.rule.startsWith("tools-"))).toEqual([]);
  });

  it.each([
    ["tools-shape", entry => { entry.extra = true; }],
    ["tools-shape", entry => { delete entry.outputSchema; }],
    ["tools-name", entry => { entry.name = "mayotray.other.inspect"; }],
    ["tools-name", entry => { entry.name = "mayotray.calc.too.deep"; }],
    ["tools-description", entry => { entry.description = "  "; }],
    ["tools-mode", entry => { entry.mode = "write"; }],
    ["tools-schema", entry => { entry.inputSchema = []; }],
    ["tools-schema", entry => { entry.inputSchema.type = "not-json"; }],
    ["tools-schema", entry => { entry.outputSchema.$schema = "http://example.test/draft"; }],
    ["tools-dto", entry => { delete entry.inputSchema.additionalProperties; }],
    ["tools-dto", entry => { entry.inputSchema.$defs = { arrow: { items: { oneOf: [{ ...fixed(), additionalProperties: true }] } } }; }],
  ])("rejects invalid descriptor %s", (rule, mutate) => {
    const f = fixture();
    f.update(descriptor, ([entry]) => mutate(entry));
    hasRule(f, rule, descriptor);
  });

  it("rejects duplicate descriptor keys and names without JSON.parse hiding them", () => {
    const f = fixture();
    f.write(descriptor, f.read(descriptor).replace('"mode": "inspect"', '"mode": "inspect",\n    "mode": "inspect"'));
    hasRule(f, "tools-shape", descriptor, 24);
    f.write(descriptor, [...tools(), ...tools()]);
    hasRule(f, "tools-name", descriptor);
  });

  it("documents only known paths, matches nested kit names, and allows conditional schema refinements", () => {
    const f = fixture();
    const file = `${calc}/codec/tools.json`;
    f.write(file, tools().map(tool => ({
      ...tool, name: "mayotray.calc.codec.inspect",
      inputSchema: { ...fixed(), if: { properties: { x: { const: 1 } } }, then: { properties: { x: { minimum: 1 } } } },
    })));
    hasRule(f, "tools-export", manifest);
    f.update(manifest, data => { data.exports["./codec/tools.json"] = "./codec/tools.json"; });
    expect(f.check()).toEqual([]);
    f.remove(file);
    hasRule(f, "tools-missing", file);
  });
});
