import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_MODULE_ID, rolldown } from "rolldown";
import { parseAst } from "rolldown/parseAst";
import { transformSync } from "rolldown/utils";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { interchangeSubpaths, requiresToolCatalog } from "../../../scripts/check-fast.contracts.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workspace = join(root, "packages");
const blood = join(root, "blood");
const read = file => readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const directories = path => readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
const packages = directories(workspace)
  .map(dir => ({ dir, path: join(workspace, dir), manifestPath: join(workspace, dir, "package.json") }))
  .filter(({ manifestPath }) => existsSync(manifestPath))
  .map(pkg => ({ ...pkg, manifest: json(pkg.manifestPath) }));
const publicPackages = packages.filter(({ manifest }) => manifest.private !== true);
const byName = new Map(packages.map(pkg => [pkg.manifest.name, pkg]));
const bloodPackages = new Map(directories(blood).flatMap(dir => {
  const file = join(blood, dir, "package.blood");
  if (!existsSync(file)) return [];
  const name = read(file).match(/^\s*name:\s*"([^"]+)"/m)?.[1];
  return name ? [[name, dir]] : [];
}));
const wasmVariants = pkg => [...bloodPackages.keys()]
  .filter(name => name === `mayotray.${pkg.dir}_wasm` || name.startsWith(`mayotray.${pkg.dir}.`) && name.endsWith("_wasm"))
  .map(name => ({ id: name.slice(0, -"_wasm".length), subpath: name.slice(`mayotray.${pkg.dir}`.length, -"_wasm".length).replaceAll(".", "/") }))
  .concat(["sheet", "table"].includes(pkg.dir) ? [{ id: "mayotray.csv", subpath: "/csv" }] : []);
const licenseTerms = text => text.slice(text.indexOf("Permission is hereby granted")).replace(/\s+/g, " ").trim();
const mitTerms = licenseTerms(read(join(root, "LICENSE")).split("Third-party notices")[0]);
const jsFile = /\.[cm]?[jt]sx?$/;
const runtimeFile = /\.[cm]?jsx?$/;
const declaration = /\.d\.[cm]?ts$/;
const nodeSubpath = /(?:^|\/)node(?:\/|$)/;
const infrastructureSubpaths = new Map([
  ["@mayotray/kv", new Set(["./sqlite"])],
  ["@mayotray/host", new Set(["./testing", "./sqlite"])],
  ["@mayotray/cloudflare", new Set(["./outbox", "./realtime", "./search"])],
  ["@mayotray/selection", new Set(["./sqlite", "./sqlite/node"])],
  ["@mayotray/tray", new Set(["./sqlite"])],
]);
const infrastructureBlood = new Map([
  ["@mayotray/kv", []],
  ["@mayotray/host", ["mayotray.brain"]],
  ["@mayotray/cloudflare", ["mayotray.sheet.xlsx"]],
  ["@mayotray/selection", ["mayotray.brain"]],
  ["@mayotray/tray", ["mayotray.link"]],
]);
const sheetTiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];

function files(dir, skip = new Set()) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith(".") || skip.has(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path, skip) : [path];
  }).sort();
}

function exportTargets(target) {
  if (target === null || target === undefined) return [];
  if (typeof target === "string") return [target];
  return Object.values(target).flatMap(exportTargets);
}

function exportedEntries(exports, packedFiles) {
  return Object.entries(exports).flatMap(([key, target]) => {
    if (!key.includes("*")) return [key];
    return exportTargets(target).flatMap(path => {
      if (!path.includes("*")) return [];
      const [prefix, suffix] = path.split("*");
      return packedFiles
        .filter(file => file.startsWith(prefix) && file.endsWith(suffix))
        .map(file => key.replace("*", file.slice(prefix.length, file.length - suffix.length)));
    });
  });
}

function provides(exports = {}, key) {
  if (Object.hasOwn(exports, key)) return exportTargets(exports[key]).length > 0;
  return Object.entries(exports).some(([pattern, target]) => {
    if (!pattern.includes("*") || !exportTargets(target).length) return false;
    const [prefix, suffix] = pattern.split("*");
    return key.startsWith(prefix) && key.endsWith(suffix) && key.length > prefix.length + suffix.length;
  });
}

function* nodes(node) {
  if (!node || typeof node.type !== "string") return;
  yield node;
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) yield* nodes(child);
  }
}

function ast(code, file) {
  const lang = file.endsWith(".tsx") ? "tsx" : file.endsWith(".jsx") ? "jsx" : /\.[cm]?ts$/.test(file) ? "ts" : "js";
  return parseAst(code, { lang }, file);
}

function text(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") return node.quasis.map(part => part.value.cooked).join("*");
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = text(node.left);
    const right = text(node.right);
    if (left !== undefined || right !== undefined) return (left ?? "*") + (right ?? "*");
  }
}

function importMeta(node, name) {
  return node?.type === "MemberExpression" &&
    node.object.type === "MetaProperty" && node.object.meta.name === "import" &&
    (node.computed ? text(node.property) : node.property.name) === name;
}

function moduleReferences(tree) {
  return [...nodes(tree)].flatMap(node => {
    let source;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
      case "TSImportType":
      case "ImportExpression":
        source = node.source;
        break;
      case "TSExternalModuleReference":
        source = node.expression;
        break;
      case "CallExpression":
        if (node.callee.name === "require" || importMeta(node.callee, "resolve") ||
          node.callee.object?.name === "require" && node.callee.property?.name === "resolve") source = node.arguments[0];
        break;
      case "NewExpression":
        if (node.callee.name === "URL" && importMeta(node.arguments[1], "url")) source = node.arguments[0];
        break;
    }
    const specifier = text(source);
    return specifier === undefined ? [] : [{ specifier, start: source.start }];
  });
}

function privateReferences(pkg, file, packed) {
  const code = read(file);
  const directives = [...code.matchAll(/^[ \t]*\/\/\/\s*<reference\s+(?:path|types)=["']([^"']+)["']/gm)]
    .map(match => ({ specifier: match[1], start: match.index }));
  return [...moduleReferences(ast(code, file)), ...directives].flatMap(({ specifier, start }) => {
    let issue;
    if (/^\.{1,2}[/\\]|^file:|^\//.test(specifier)) {
      const target = specifier.startsWith("file:") ? fileURLToPath(specifier) : resolve(dirname(file), specifier);
      const owner = relative(dirname(pkg.path), target).split(sep)[0];
      if (packages.some(other => other.dir !== pkg.dir && (other.dir === owner || owner.includes("*") && matchesGlob(other.dir, owner)))) {
        issue = "use the sibling package's public export instead of a file path";
      }
    } else {
      const match = specifier.match(/^(@mayotray\/[^/]+)(?:\/(.+))?$/);
      if (!match) return [];
      const [, name, part] = match;
      const candidates = name.includes("*") ? publicPackages.filter(other => matchesGlob(other.manifest.name, name)) : [byName.get(name)];
      const key = part ? `./${part.replaceAll("*", "conformance-placeholder")}` : ".";
      if (!candidates.some(target => target && target.manifest.private !== true && provides(target.manifest.exports, key))) {
        issue = "does not name a public package export";
      } else if (packed && !name.includes("*") && name !== packed.name &&
        ![packed.dependencies, packed.optionalDependencies, packed.peerDependencies].some(deps => Object.hasOwn(deps ?? {}, name))) {
        issue = "missing packed runtime dependency";
      }
    }
    return issue ? [`${relative(pkg.path, file)}:${code.slice(0, start).split("\n").length}: ${specifier} — ${issue}`] : [];
  });
}

const nodeGlobals = ["__dirname", "__filename", "Buffer", "clearImmediate", "exports", "fs", "global", "module", "path", "process", "require", "setImmediate"];
const injected = "conformance-node-global:";
const globalProbes = Object.fromEntries(nodeGlobals.map(name => [name, `${injected}${name}`]));
const globalHolders = new Set(["globalThis", "self", "window"]);

function assertBrowserCode(code, file) {
  const tree = ast(code, file);
  const offenders = new Set(moduleReferences(tree).map(ref => ref.specifier)
    .filter(specifier => isBuiltin(specifier) || specifier.startsWith("node:")));
  for (const node of nodes(tree)) {
    if (node.type === "ImportExpression" && text(node.source) === undefined) offenders.add("unverifiable dynamic import");
    if (node.type === "MemberExpression" && globalHolders.has(node.object.name)) {
      const name = node.computed ? text(node.property) : node.property.name;
      if (nodeGlobals.includes(name)) offenders.add(`${node.object.name}.${name}`);
    }
    const pattern = node.type === "VariableDeclarator" && globalHolders.has(node.init?.name) ? node.id :
      node.type === "AssignmentExpression" && globalHolders.has(node.right.name) ? node.left : undefined;
    for (const { key, computed } of pattern?.properties ?? []) {
      const name = computed ? text(key) : key?.name ?? text(key);
      if (nodeGlobals.includes(name)) offenders.add(name);
    }
  }
  const result = transformSync(file, code, { inject: globalProbes });
  assert.deepEqual(result.errors, [], file);
  for (const { specifier } of moduleReferences(ast(result.code, file))) {
    if (specifier.startsWith(injected)) offenders.add(specifier.slice(injected.length));
  }
  assert.equal(offenders.size, 0, `${file} references Node builtins/globals: ${[...offenders].join(", ")}`);
}

async function browserBundle(staging, specifier, manifest) {
  const entry = join(staging, "browser-entry.mjs");
  writeFileSync(entry, manifest
    ? `export { default } from ${JSON.stringify(specifier)} with { type: "json" };\n`
    : `import * as sdk from ${JSON.stringify(specifier)};\nexport { sdk };\n`);
  const bundle = await rolldown({
    cwd: staging,
    input: entry,
    platform: "browser",
    treeshake: false,
    onLog(level, log, handler) {
      if (log.code === "UNRESOLVED_IMPORT") handler("error", log);
      else handler(level, log);
    },
    plugins: [{
      name: "browser-sdk-contract",
      resolveId(source) {
        assert(!isBuiltin(source) && !source.startsWith("node:"), `Node builtin: ${source}`);
      },
      transform(code, file) {
        if (file !== RUNTIME_MODULE_ID && jsFile.test(file)) assertBrowserCode(code, file);
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "es" });
    if (manifest) {
      assert.equal(output.length, 1, `${specifier}: manifest emitted extra chunks or assets`);
      const [chunk] = output;
      assert.equal(chunk.type, "chunk");
      assert.deepEqual(Object.keys(chunk.modules).sort(), [entry, manifest].sort());
      assert.deepEqual(chunk.exports, ["default"]);
      assert.deepEqual(
        (await import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`)).default,
        json(manifest),
      );
    }
    const chunks = new Set(output.map(item => item.fileName));
    for (const chunk of output.filter(item => item.type === "chunk")) {
      for (const dependency of [...chunk.imports, ...chunk.dynamicImports]) {
        expect(chunks.has(dependency), `unbundled dependency: ${dependency}`).toBe(true);
      }
      assertBrowserCode(chunk.code, chunk.fileName);
    }
  } finally {
    await bundle.close();
  }
}

function installOffline(staging, cwd, dirs) {
  const tarballs = dirs.map(dir => join(staging, `${dir}.tgz`));
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--cache", join(cwd, "cache"), ...tarballs], { cwd });
}

function emitConsumerDeclarations(cwd) {
  execFileSync("tsc", ["--ignoreConfig", "--module", "NodeNext", "--target", "ES2024", "--strict",
    "--skipLibCheck", "false", "--types", "node", "--typeRoots", join(root, "node_modules/@types"),
    "--exactOptionalPropertyTypes", "--declaration", "--emitDeclarationOnly", "consumer.mts"], { cwd, stdio: "inherit" });
}

it("discovers public packages", () => {
  expect(publicPackages.length).toBeGreaterThan(0);
  expect(new Set(publicPackages.map(({ manifest }) => manifest.name)).size).toBe(publicPackages.length);
});

it("rejects transitive lazy Node usage in a browser bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-browser-probe-"));
  const fixture = join(dir, "node_modules", "probe");
  try {
    mkdirSync(fixture, { recursive: true });
    writeFileSync(join(fixture, "package.json"), JSON.stringify({
      type: "module", exports: { browser: "./browser.js", default: "./node.js" },
    }));
    writeFileSync(join(fixture, "node.js"), "export { readFileSync } from 'node:fs';");
    writeFileSync(join(fixture, "browser.js"), "export { value } from './lazy.js';");
    const lazy = join(fixture, "lazy.js");
    writeFileSync(lazy, "export const value = (process) => ({ process, Buffer: 'browser string' });");
    await browserBundle(dir, "probe");
    for (const [code, complaint] of [
      ["export const value = () => import('fs/promises');", "fs/promises"],
      ["export const value = () => process.env.NODE_ENV;", "process"],
      ["export const value = () => typeof Buffer;", "Buffer"],
      ["export const value = () => globalThis?.['Buffer'];", "globalThis.Buffer"],
    ]) {
      writeFileSync(lazy, code);
      await expect(browserBundle(dir, "probe")).rejects.toThrow(complaint);
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

it("bundles a manifest as only its JSON default export", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-browser-json-"));
  const fixture = join(dir, "node_modules", "probe");
  try {
    mkdirSync(fixture, { recursive: true });
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ exports: { "./tools.json": "./tools.json" } }));
    const manifest = join(fixture, "tools.json");
    writeFileSync(manifest, JSON.stringify([{ name: "probe.tool", description: "JSON data only" }]));
    await browserBundle(dir, "probe/tools.json", manifest);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe.each(publicPackages)("$manifest.name source", pkg => {
  it("uses public sibling APIs in source, scripts, and tests", () => {
    const paths = files(pkg.path, new Set(["dist", "node_modules", "coverage"])).filter(file => jsFile.test(file));
    const violations = paths.flatMap(file => privateReferences(pkg, file));
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

describe("packed public packages", () => {
  let staging;

  beforeAll(() => {
    staging = mkdtempSync(join(tmpdir(), "mayotray-sdk-conformance-"));
    for (const { dir, path } of publicPackages) {
      const tarball = join(staging, `${dir}.tgz`);
      const destination = join(staging, "node_modules", "@mayotray", dir);
      execFileSync("pnpm", ["pack", "--out", tarball], { cwd: path, env: { ...process.env, npm_config_ignore_scripts: "true" } });
      mkdirSync(destination, { recursive: true });
      execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", destination]);
    }
  }, 90_000);

  afterAll(() => {
    if (staging) rmSync(staging, { force: true, recursive: true });
  });

  it("opens a packed SQLite host only on Node and keeps it out of the browser entrypoints", async () => {
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import * as root from "@mayotray/host";
      import * as client from "@mayotray/host/client";
      import { createSqliteStore, openSqliteDurableHost } from "@mayotray/host/sqlite";
      assert.equal(typeof client.createSharedHostClient, "function");
      assert.equal(typeof openSqliteDurableHost, "function");
      for (const entry of [root, client]) assert.equal(entry.createSqliteStore, undefined);
      const path = "book.sqlite";
      const revision = { tx: "0", engine: "test/1", digest: "a".repeat(64) };
      const receipt = { requestId: "init", fingerprint: "b".repeat(64), tx: "0", result: "{}" };
      {
        using storage = createSqliteStore({ path });
        const entry = { revision, base: null, operation: "{}", context: "{}", diff: null, patch: [], build: "test", tier: "test" };
        assert.equal((await storage.commit("book", { entry, receipt, checkpoint: { revision, rows: [] } })).kind, "committed");
      }
      using cold = createSqliteStore({ path });
      assert.deepEqual(await cold.head("book"), revision);
      assert.deepEqual(await cold.receipt("book", "init"), receipt);
    `], { cwd: staging });
    await expect(browserBundle(staging, "@mayotray/host/sqlite")).rejects.toThrow(/@mayotray\/host\/sqlite/);
  });

  it("keeps both packed KV SQLite entrypoints out of browser bundles", async () => {
    for (const specifier of ["@mayotray/kv/sqlite", "@mayotray/kv/sqlite/node"]) {
      await expect(browserBundle(staging, specifier)).rejects.toThrow(specifier);
    }
  });

  it("emits strict packed KV session declarations and rejects invalid factory options", () => {
    writeFileSync(join(staging, "session.mts"), `
      import { createKvStorage, createSession, type BrainPort } from "@mayotray/host";
      import { createMemoryKV } from "@mayotray/kv";
      import { createSqliteKV } from "@mayotray/kv/sqlite";
      import { createDurableTable } from "@mayotray/table";
      import { createDurableTodos } from "@mayotray/todos";
      import { createDurablePlan } from "@mayotray/plan";
      declare const brain: BrainPort, wasm: WebAssembly.Module;
      using kv = createSqliteKV({ path: ":memory:" });
      const session = createSession({
        brain, storage: createKvStorage(kv, "team"), actor: "reader", authorize: () => true,
        sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
      });
      export const memory = createKvStorage(createMemoryKV(), "scratch");
      export const board = session.open("board", createDurableTodos, { wasm });
      session.open("table", createDurableTable, { wasm: new Uint8Array() }).snapshot();
      const extra = { wasm, actor: "other" };
      // @ts-expect-error the session supplies the store
      session.open("board", createDurableTodos, { wasm, store: session.store("other") });
      // @ts-expect-error unknown options are rejected even through variables
      session.open("board", createDurableTodos, extra);
      // @ts-expect-error WebAssembly.Module is not a string
      session.open("table", createDurableTable, { wasm: "path" });
      // @ts-expect-error a plan requires a calendar
      session.open("plan", createDurablePlan, { wasm });
      // @ts-expect-error factory options retain their specific types
      session.open("plan", createDurablePlan, { wasm, calendar: 1 });
    `);
    execFileSync("tsc", ["--ignoreConfig", "--module", "NodeNext", "--target", "ES2024", "--strict",
      "--exactOptionalPropertyTypes", "--declaration", "--emitDeclarationOnly", "session.mts"], { cwd: staging });
  });

  it("installs Selection without Tray and runs a strict consumer through both Node-only SQLite entries", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mayotray-selection-consumer-"));
    try {
      const closure = ["brain", "host", "selection"];
      installOffline(staging, cwd, closure);
      expect(readdirSync(join(cwd, "node_modules/@mayotray")).sort()).toEqual(closure);
      const pkg = json(join(cwd, "node_modules/@mayotray/selection/package.json"));
      expect(pkg.dependencies).toEqual({ "@mayotray/host": `^${pkg.version}` });
      writeFileSync(join(cwd, "consumer.mts"), `
        import assert from "node:assert/strict";
        import { createBrain } from "@mayotray/brain";
        import { loadBrainWasm } from "@mayotray/brain/node";
        import { createSqliteStore } from "@mayotray/host/sqlite";
        import * as sdk from "@mayotray/selection";
        import { createSqliteSelectionLog } from "@mayotray/selection/sqlite";
        import { createSqliteSelectionLog as reopen } from "@mayotray/selection/sqlite/node";

        assert(!("createSqliteSelectionLog" in sdk));
        const options = {
          actor: "editor", brain: createBrain({ wasm: loadBrainWasm() }), authorize: () => true,
          head: async () => ({ tx: "1", engine: "board/1", digest: "a".repeat(64) }),
        };
        export const memory = sdk.createSelections({
          ...options, log: sdk.createMemorySelectionLog<string>(), resolve: () => [true, false, true],
        });
        const key = { doc: "board", name: "Available" };
        const rule = { ...key, inputs: ["C3", "A1", "B2"], block: { runtime: "cells/1", source: "available" } };
        assert.deepEqual((await memory.define(rule, null)).result?.refs, ["C3", "B2"]);
        const path = "selection.sqlite";
        async function seed() {
          using store = createSqliteStore({ path });
          const selection = sdk.createSelections({
            ...options, log: createSqliteSelectionLog<string>(store), resolve: () => [false, true, false],
          });
          const first = await selection.define(rule, null);
          const latest = await selection.define({ ...rule, inputs: ["B2", "D4", "A1"] }, first.revision.tx);
          assert.deepEqual(first.result?.refs, ["A1"]);
          assert.deepEqual(latest.result?.refs, ["D4"]);
          assert.deepEqual(latest.base, first.revision);
          return { first, latest };
        }
        const { first, latest } = await seed();
        using store = createSqliteStore({ path });
        export const reopened = sdk.createSelections({
          ...options, log: reopen<string>(store), resolve: () => assert.fail("history ran the resolver"),
        });
        assert.deepEqual(await reopened.read(key, first.revision.tx), first);
        assert.deepEqual(await reopened.read(key), latest);
      `);
      emitConsumerDeclarations(cwd);
      execFileSync(process.execPath, ["consumer.mts"], { cwd });
      await browserBundle(cwd, "@mayotray/selection");
      for (const key of ["./sqlite", "./sqlite/node"]) {
        expect(pkg.exports[key].browser).toBeNull();
        const specifier = `@mayotray/selection${key.slice(1)}`;
        await expect(browserBundle(cwd, specifier)).rejects.toThrow(specifier);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it("installs Tray offline and runs a strict consumer through both Node-only SQLite entries", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mayotray-tray-consumer-"));
    try {
      installOffline(staging, cwd, ["host", "brain", "link", "sheet", "doc", "slides", "selection", "tray"]);
      const pkg = json(join(cwd, "node_modules/@mayotray/tray/package.json"));
      for (const name of ["@mayotray/host", "@mayotray/selection", "@mayotray/sheet"]) {
        expect(pkg.dependencies[name]).toBe(`^${pkg.version}`);
      }
      copyFileSync(join(import.meta.dirname, "tray-consumer.mts"), join(cwd, "consumer.mts"));
      emitConsumerDeclarations(cwd);
      execFileSync(process.execPath, ["consumer.mts"], { cwd });
      for (const specifier of ["@mayotray/tray/sqlite", "@mayotray/tray/sqlite/node"]) {
        await expect(browserBundle(cwd, specifier)).rejects.toThrow(specifier);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it("exposes HostError refusals from every packed interchange module", () => {
    const entries = publicPackages.flatMap(({ manifest }) =>
      interchangeSubpaths(manifest).map(key => manifest.name + key.slice(1)));
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { HostError } from "@mayotray/host";
      for (const specifier of process.argv.slice(1)) {
        const exports = Object.entries(await import(specifier));
        const errors = exports.filter(([key]) => /(?:Refusal|Error)$/.test(key));
        assert(errors.length, specifier + ": missing refusal class");
        for (const [key, Class] of errors) assert(Class.prototype instanceof HostError, specifier + ": " + key);
      }
    `, ...entries], { cwd: staging });
  });

  describe.each(publicPackages)("$manifest.name", pkg => {
    const { dir, manifest } = pkg;
    const name = `@mayotray/${dir}`;
    const cli = manifest.kind === "cli";
    const variants = wasmVariants(pkg);
    const packedPath = () => join(staging, "node_modules", name);
    const packedFiles = () => files(packedPath()).map(file => `./${relative(packedPath(), file)}`);

    it("ships a README and full MIT license", () => {
      const packed = json(join(packedPath(), "package.json"));
      expect(manifest.name).toBe(name);
      expect(manifest.license).toBe("MIT");
      expect(packed.name).toBe(name);
      expect(packed.license).toBe("MIT");
      const license = read(join(packedPath(), "LICENSE"));
      expect(license).toMatch(/^MIT License\s+Copyright \(c\) \d{4}[^\n]*\S/m);
      expect(licenseTerms(license).startsWith(mitTerms), `${name} is missing the full MIT grant and disclaimer`).toBe(true);
      expect(read(join(packedPath(), "README.md")).trim()).not.toBe("");
    });

    it("documents its role, Trust Boundary, and applicable Blood installation and composition", () => {
      const path = packedPath();
      const packed = json(join(path, "package.json"));
      const readme = read(join(path, "README.md"));
      const counterpart = infrastructureBlood.get(name);
      const kind = counterpart ? "infrastructure" : packed.kind;
      expect(counterpart || ["primitive", "composed", "cli"].includes(kind), "missing public package kind").toBeTruthy();
      expect(packed.kind).toBe(manifest.kind);
      expect(packed.composes).toEqual(manifest.composes);
      const intro = readme.split(/^##\s/m)[0].replace(/[*_`]/g, "");
      const role = readme.split(/^## (?:Package )?Role[ \t]*\r?$/m)[1]?.split(/^#{1,2} /m)[0] ?? "";
      expect(`${intro}\n${role}`, `README should state its ${kind} role`).toMatch(new RegExp(`\\b${kind}\\b`, "i"));
      const trust = readme.split(/^## Trust Boundary[ \t]*\r?$/m)[1]?.split(/^#{1,2} /m)[0]?.trim();
      expect(trust, "missing Trust Boundary prose explaining host responsibility").toMatch(/\b(host|caller|deployment|application|operator)\b/i);

      const commands = [...readme.matchAll(/^```(?:sh|bash|shell)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)]
        .flatMap(([, block]) => block.split(/\r?\n/).map(line => line.trim()));
      const expectedBlood = cli ? [] : counterpart ?? [...new Set([`mayotray.${dir}`, ...variants.map(variant => variant.id)])];
      for (const id of expectedBlood) {
        expect(bloodPackages.has(id), `no Blood package for ${id}`).toBe(true);
        expect(commands).toContain(`blood pkg add --path blood/${bloodPackages.get(id)} --name ${id} github:mayotray/mayotray@v${packed.version}`);
      }
      if (kind === "composed") {
        expect(Array.isArray(packed.composes) && packed.composes.length > 0, "composed SDKs must name their primitives").toBe(true);
        expect(new Set(packed.composes).size).toBe(packed.composes.length);
        for (const id of packed.composes) {
          expect(id !== `mayotray.${dir}` && bloodPackages.has(id) && !id.endsWith("_wasm"), `invalid composed primitive: ${id}`).toBe(true);
          const peer = byName.get(`@mayotray/${id.slice("mayotray.".length).split(".")[0]}`);
          if (peer) expect(peer.manifest.kind, `composition target ${id} is not a primitive`).toBe("primitive");
          expect(readme, `README omits composed primitive ${id}`).toContain(id);
        }
      } else {
        expect(packed.composes ?? []).toEqual([]);
      }
    });

    it("ships public JS, declarations and asset export targets without private imports", () => {
      const path = packedPath();
      const packed = json(join(path, "package.json"));
      const shipped = packedFiles();
      if (shipped.some(file => file.endsWith(".wasm"))) {
        if (dir === "sheet") {
          expect(packed.files).toEqual(expect.arrayContaining(["dist", "NOTICE-blood"]));
          expect(packed.files).not.toContain("NOTICE");
          expect(shipped).not.toContain("./NOTICE");
        } else {
          expect(packed.files).toContain("NOTICE");
        }
        const notice = dir === "sheet" ? "dist/wasm/NOTICE" : "NOTICE";
        expect(read(join(path, notice))).toEqual(read(join(root, dir === "sheet" ? "blood/mayotray_sheet/NOTICE" : `packages/${dir}/NOTICE`)));
        expect(read(join(path, "dist/wasm/NOTICE-runtime"))).toEqual(read(join(blood, "NOTICE-runtime")));
        if (dir === "sheet") expect(read(join(path, "NOTICE-blood"))).toContain("Blood 0.0.30");
        if (dir === "calendar") expect(read(join(path, notice))).toContain(read(join(blood, "mayotray_calendar/zone-data/NOTICE")));
      }
      if (!cli) expect(packed.exports?.["."]).toBeDefined();
      for (const [key, value] of Object.entries(packed.exports ?? {})) {
        for (const target of exportTargets(value)) {
          expect(target.startsWith("./") && !target.split("/").includes(".."), `${key}: unsafe target ${target}`).toBe(true);
          expect(shipped.some(file => matchesGlob(file, target)), `${key} targets an unpacked file (${target}); run pnpm build first`).toBe(true);
        }
        if (exportTargets(value).some(target => runtimeFile.test(target))) {
          expect(exportTargets(value.types).some(target => declaration.test(target)), `${key} needs a declaration export`).toBe(true);
        }
      }
      const required = cli ? [] : [".", ...variants.flatMap(({ subpath }) => [`.${subpath || ""}`, `.${subpath}/node`])];
      for (const subpath of required) {
        const targets = exportTargets(packed.exports[subpath]);
        expect(targets.some(target => runtimeFile.test(target)), `missing JS export ${subpath}`).toBe(true);
      }
      const violations = shipped.filter(file => jsFile.test(file)).flatMap(file => privateReferences({ ...pkg, path }, join(path, file), packed));
      expect(violations, violations.join("\n")).toEqual([]);
    });

    if (requiresToolCatalog(manifest)) {
      it("packs plain JSON tool catalogs and bundles them without SDK or Node code", async () => {
        const { exports, dependencies, optionalDependencies, peerDependencies } = json(join(packedPath(), "package.json"));
        const catalogs = Object.keys(exports).filter(key => key === "./tools.json" || key.endsWith("/tools.json"));
        const required = ["./tools.json", ...variants.filter(({ subpath }) => subpath).map(({ subpath }) => `.${subpath}/tools.json`)];
        for (const key of interchangeSubpaths(manifest)) required.push(`${key}/tools.json`);
        expect(catalogs).toEqual(expect.arrayContaining(required));
        for (const deps of [dependencies, optionalDependencies, peerDependencies]) {
          expect(Object.keys(deps ?? {}).filter(dependency => /(?:^|[/_-])(?:mcp|modelcontextprotocol)(?:$|[/_-])/i.test(dependency))).toEqual([]);
        }
        for (const key of catalogs) {
          if (key !== "./tools.json") {
            expect(exportTargets(exports[key.slice(0, -"/tools.json".length)]).some(target => runtimeFile.test(target))).toBe(true);
          }
          expect(exports[key]).toBe(key);
          expect(manifest.files).toContain(key.slice(2));
          const file = join(packedPath(), key);
          const specifier = `${name}${key.slice(1)}`;
          const value = execFileSync(process.execPath, ["--input-type=module", "-e", `
            const { default: tools } = await import(process.argv[1], { with: { type: "json" } });
            console.log(JSON.stringify(tools));
          `, specifier], { cwd: staging, encoding: "utf8" });
          expect(JSON.parse(value)).toEqual(json(file));
          await browserBundle(staging, specifier, file);
        }
      }, 30_000);
    }

    for (const { id, subpath } of variants) {
      it(`${id} loads packaged Wasm only from its /node export`, () => {
        const { exports } = json(join(packedPath(), "package.json"));
        const browser = `${name}${subpath}`;
        const node = `${browser}/node`;
        expect(provides(exports, `.${subpath}/node`), `missing Node loader export ${node}`).toBe(true);
        const base = (subpath ? subpath.split("/").at(-1) : dir)
          .replace(/(?:^|[-_])([a-z])/g, (_, letter) => letter.toUpperCase());
        const loader = id === "mayotray.csv" ? `load${dir[0].toUpperCase() + dir.slice(1)}CsvWasm` : `load${base}Wasm`;
        const wasm = [...new Set(exportedEntries(exports, packedFiles()).filter(key => key.endsWith(".wasm")))];
        const cases = id === "mayotray.sheet" ?
          sheetTiers.map(tier => [tier, `./wasm/${tier}.wasm`]) :
          wasm.filter(key => {
            const asset = id.slice("mayotray.".length).replaceAll(".", "_");
            return key.endsWith(`/${asset}.wasm`) || key.endsWith(`/mayotray_${asset}.wasm`);
          }).map(key => [null, key]);
        expect(cases.length, `no packaged Wasm asset for ${id}`).toBeGreaterThan(0);
        for (const [, key] of cases) expect(wasm).toContain(key);

        execFileSync(process.execPath, ["--input-type=module", "-e", `
          import assert from "node:assert/strict";
          import { readFileSync } from "node:fs";
          const [browser, node, loader, cases] = JSON.parse(process.argv[1]);
          const root = await import(browser);
          assert(!Object.hasOwn(root, loader), browser + " exposes its Node loader");
          const sdk = await import(node);
          assert.equal(typeof sdk[loader], "function", node + " lacks " + loader);
          for (const [argument, asset] of cases) {
            const bytes = await (argument === null ? sdk[loader]() : sdk[loader](argument));
            assert(bytes instanceof Uint8Array, node + " must return Wasm bytes");
            const expected = readFileSync(new URL(import.meta.resolve(browser.split("/").slice(0, 2).join("/") + asset.slice(1))));
            assert.equal(Buffer.compare(bytes, expected), 0, node + " did not load " + asset);
            assert(WebAssembly.validate(bytes), asset + " is not valid Wasm");
          }
        `, JSON.stringify([browser, node, loader, cases])], { cwd: staging });
      });
    }

    if (cli) {
      it("ships usable Unix bin targets", () => {
        expect(variants, "a CLI must use public SDKs rather than ship its own engine").toEqual([]);
        const { bin } = json(join(packedPath(), "package.json"));
        const commands = typeof bin === "string" ? [[dir, bin]] : Object.entries(bin ?? {});
        expect(commands.length).toBeGreaterThan(0);
        const shipped = packedFiles();
        for (const [command, target] of commands) {
          expect(command).toMatch(/^[a-z][a-z0-9._-]*$/);
          expect(typeof target).toBe("string");
          const member = target.startsWith("./") ? target : `./${target}`;
          expect(runtimeFile.test(member) && shipped.includes(member), `bin ${command} targets an unpacked executable (${target})`).toBe(true);
          const executable = join(packedPath(), member);
          expect(read(executable)).toMatch(/^#![^\r\n]*\bnode\b/);
          expect(execFileSync(executable, ["--help"], { cwd: staging, encoding: "utf8", timeout: 5_000 }).trim()).not.toBe("");
        }
      }, 30_000);
    } else {
      it("emits strict browser root declarations without Node or other SDK roots", () => {
        const consumer = `browser-${dir}.mts`;
        const source = [`import * as sdk from ${JSON.stringify(name)};`, "export { sdk };"];
        if (dir === "tray") source.push(`
          export async function useTray(options: sdk.TrayOptions) {
            using tray = await sdk.openTray(options);
            return tray.documents();
          }
        `);
        writeFileSync(join(staging, consumer), source.join("\n"));
        execFileSync("tsc", ["--ignoreConfig", "--module", "Preserve", "--moduleResolution", "Bundler",
          "--customConditions", "browser", "--target", "ES2024", "--lib", "ES2024,DOM", "--types", "",
          "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck", "false", "--declaration",
          "--emitDeclarationOnly", consumer], { cwd: staging, stdio: "inherit" });
      });

      it("bundles browser entrypoints and codecs without Node", async () => {
        const { exports } = json(join(packedPath(), "package.json"));
        const entries = exportedEntries(exports, packedFiles()).filter(key =>
          key === "." || (!nodeSubpath.test(key) && !infrastructureSubpaths.get(name)?.has(key) &&
            Object.entries(exports).some(([pattern, target]) => matchesGlob(key, pattern) && exportTargets(target).some(file => runtimeFile.test(file)))));
        for (const key of new Set(entries)) await browserBundle(staging, `${name}${key.slice(1)}`);
      }, 30_000);
    }
  });
});
