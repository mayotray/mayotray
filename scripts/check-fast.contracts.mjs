import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { parseAst } from "rolldown/parseAst";
import { nodes, propertyName } from "./check-fast.source.mjs";
import { parseInstallerBlood, parsePinnedBlood, parseReleaseVersion } from "./versioning.mjs";

const sdk = "@mayotray/";
const infra = new Set(["host", "cloudflare"]);
const kinds = new Set(["primitive", "composed", "cli"]);
const runtime = /\.[cm]?jsx?$/;
const declaration = /\.d\.[cm]?ts$/;
const own = (value, key) => Object.hasOwn(value ?? {}, key);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const safePath = value => typeof value === "string" && value.startsWith("./") &&
  !/[\\%?#\u0000-\u0020]/.test(value) && value.slice(2).split("/").every(part =>
    part && part !== "." && part !== ".." && part.toLowerCase() !== "node_modules");
const mitTerms = text => text?.split(/(?=Permission is hereby granted)/)[1]?.split("Third-party notices")[0]
  .replace(/\s+/g, " ").trim();
const mcp = /^(?:@(?:modelcontextprotocol|mcp)\/|@ai-sdk\/mcp(?:[-/@]|$)|(?:fastmcp|mcp|modelcontextprotocol)(?:[-/@]|$))/i;

export function wildcardMatch(pattern, value) {
  if (typeof value !== "string") return false;
  if (!pattern.includes("*")) return pattern === value;
  const [left, right] = pattern.split("*");
  return value.startsWith(left) && value.endsWith(right) && value.length > left.length + right.length;
}

export function* exportLeaves(target, path = []) {
  if (record(target) || Array.isArray(target)) {
    for (const [key, value] of Object.entries(target)) yield* exportLeaves(value, [...path, key]);
  } else {
    yield { target, path };
  }
}

export function publicExport(exports, key) {
  if (typeof exports === "string") return key === "." && safePath(exports);
  const pattern = own(exports, key) ? key : Object.keys(exports ?? {})
    .filter(candidate => wildcardMatch(candidate, key)).sort((a, b) =>
      b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
  return pattern !== undefined && [...exportLeaves(exports[pattern])].some(({ target }) => safePath(target));
}

export const hasRuntime = value => [...exportLeaves(value)].some(({ target }) => safePath(target) && runtime.test(target));

function jsonErrorOffset(text, message) {
  const position = /at position (\d+)/.exec(message)?.[1];
  if (position !== undefined) return Number(position);
  if (/Unexpected end/.test(message)) return text.length;
  const token = /^Unexpected token '([^']+)'/.exec(message)?.[1];
  if (token !== undefined) {
    const unquoted = text.replace(/"(?:\\[\s\S]|[^"\\])*"/g, value => value.replace(/[^\r\n]/g, " "));
    if (token === "]" || token === "}") {
      const trailing = new RegExp(`,\\s*\\${token}`).exec(unquoted);
      if (trailing) return trailing.index + trailing[0].length - 1;
    }
    return Math.max(0, unquoted.indexOf(token));
  }
  return 0;
}

function jsonDoc(ws, file) {
  const text = ws.read(file);
  if (text === undefined) return;
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    ws.report(file, jsonErrorOffset(text, error.message), "json-syntax", error.message,
      "Correct the JSON syntax.");
    return;
  }
  let tree;
  const getTree = () => tree ??= parseAst(`(${text})`, {}, file).body[0].expression;
  function report(path, rule, message, fix) {
    let node = getTree();
    let offset = node.start;
    for (const key of path) {
      if (node?.type === "ObjectExpression") {
        const prop = node.properties.find(property => propertyName(property) === key);
        if (!prop) break;
        offset = prop.key.start;
        node = prop.value;
      } else if (node?.type === "ArrayExpression") {
        node = node.elements[Number(key)];
        if (!node) break;
        offset = node.start;
      } else {
        break;
      }
    }
    ws.report(file, offset - 1, rule, message, fix);
  }
  function checkDuplicateKeys(rule) {
    for (const node of nodes(getTree())) {
      if (node.type !== "ObjectExpression") continue;
      const seen = new Set();
      for (const property of node.properties) {
        const name = propertyName(property);
        if (seen.has(name)) ws.report(file, property.start - 1, rule, `Duplicate JSON key ${JSON.stringify(name)}`,
          "Remove the duplicate key.");
        seen.add(name);
      }
    }
  }
  return { data, report, checkDuplicateKeys };
}

export function readPackages(ws) {
  const packages = new Map();
  for (const parent of ["packages", "examples"]) {
    for (const dir of ws.dirs(parent)) {
      const path = `${parent}/${dir}`;
      const file = `${path}/package.json`;
      const doc = jsonDoc(ws, file);
      if (!doc) continue;
      if (!record(doc.data)) {
        doc.report([], "pkg-manifest", "Package metadata must be an object", "Use a JSON object for package metadata.");
        continue;
      }
      const pkg = { ...doc, dir, path, file };
      checkManifest(ws, pkg);
      const key = parent === "packages" ? `${sdk}${dir}` : doc.data.name;
      if (!packages.has(key)) packages.set(key, pkg);
    }
  }
  return packages;
}

function checkManifest(ws, pkg) {
  const { data, report } = pkg;
  if (data.license !== "MIT") report(["license"], "pkg-license", "Workspace package.json must declare MIT", 'Set license to "MIT".');
  const publicPackage = pkg.path.startsWith("packages/") && data.private !== true;
  if (publicPackage && (!record(data.exports) || data.kind !== "cli" && !hasRuntime(data.exports["."]))) {
    report(["exports"], "pkg-exports", "SDK is missing a JavaScript root export (.)",
      "Declare exports['.'] with a JavaScript target and its types target.");
  }
  if (!record(data.exports)) return;
  function checkTarget(entry, path, inheritedTypes = false) {
    if (entry === null) return;
    if (typeof entry === "string") {
      if (!safePath(entry) || entry.includes("*") && !path[1].includes("*")) {
        report(path, "pkg-exports", `Unsafe export target ${JSON.stringify(entry)}`,
          "Use a ./ package-relative target without traversal, encoded segments, or unmatched wildcards.");
      } else if (!entry.includes("*") && (runtime.test(entry) || declaration.test(entry))) {
        const source = entry.startsWith("./dist/") ?
          pkg.dir === "host" && path[1] === "./testing" ? entry.replace(/^\.\/dist\/testing\//, "./test/") :
            entry.replace(/^\.\/dist\//, "./src/") : entry;
        const stems = [source, source.replace(/(?:\.d)?\.([cm]?)[jt]s(x?)$/, ".$1ts$2"), source.replace(/\.js$/, ".tsx")];
        if (!stems.some(file => ws.read(`${pkg.path}/${file.slice(2)}`) !== undefined)) {
          report(path, "pkg-export-source", `${path[1]} target ${entry} has no matching source`,
            "Point the export at the runtime or declaration generated from an existing source file.");
        }
      }
      if (!inheritedTypes && (runtime.test(entry) || entry.endsWith(".wasm") || path[1].endsWith(".wasm"))) {
        report(path, "pkg-export-types", `${path[1]} target ${entry} has no declaration target`,
          "Add a types condition pointing to its .d.ts (or .d.mts/.d.cts) before the runtime condition.");
      }
      return;
    }
    if (!record(entry) && !Array.isArray(entry) || Object.keys(entry).length === 0) {
      report(path, "pkg-exports", "Invalid export target", "Use a package-relative string, null, or a non-empty conditional export.");
      return;
    }
    if (record(entry) && (!own(entry, "default") || own(entry, "import") &&
        ![...exportLeaves(entry.default)].some(({ target }) => safePath(target)))) {
      report(path, "pkg-export-default", `${path[1]} has a conditional export without a default fallback`,
        "Provide a sibling default condition, explicitly null for Node-only exports.");
    }
    let hasTypes = inheritedTypes;
    for (const [condition, target] of Object.entries(entry)) {
      if (condition === "types") {
        const leaves = [...exportLeaves(target)].filter(leaf => leaf.target !== null);
        if (!leaves.length || leaves.some(leaf => !safePath(leaf.target) || !declaration.test(leaf.target))) {
          report([...path, condition], "pkg-export-types", `${path[1]} types is not a declaration target`,
            "Point types at a package-relative .d.ts, .d.mts or .d.cts file.");
        } else {
          hasTypes = true;
        }
        checkTarget(target, [...path, condition], true);
      } else {
        if (!Array.isArray(entry) && (/^\d+$/.test(condition) || condition.startsWith("."))) {
          report([...path, condition], "pkg-exports", `Invalid export condition ${JSON.stringify(condition)}`,
            "Use a condition such as import, require, or default.");
        }
        checkTarget(target, [...path, condition], hasTypes);
      }
    }
  }
  for (const [key, entry] of Object.entries(data.exports)) {
    if (!publicPackage && !key.endsWith(".wasm") && ![...exportLeaves(entry)].some(({ target }) =>
      typeof target === "string" && target.endsWith(".wasm"))) continue;
    if (key !== "." && (!safePath(key) || key.split("*").length > 2)) {
      report(["exports", key], "pkg-exports", `Invalid export subpath ${JSON.stringify(key)}`,
        "Use . or a safe ./ subpath with at most one wildcard.");
    }
    checkTarget(entry, ["exports", key]);
  }
}

function checkReleaseNotices(ws) {
  const notices = globSync("packages/*/NOTICE*", { cwd: ws.root, withFileTypes: true }).filter(file => file.isFile());
  if (!notices.length) return;
  const directory = mkdtempSync(join(tmpdir(), "mayotray-release-notices-"));
  try {
    const stage = spawnSync(process.execPath, ["--input-type=module", "-e",
      'import { stageAssets } from "./scripts/wasm-manifest.mjs"; stageAssets({ artifacts: [] }, process.argv[1]);',
      directory], { cwd: ws.root, encoding: "utf8" });
    if (stage.status !== 0) {
      ws.report("scripts/wasm-manifest.mjs", 0, "wasm-release-notice", `Cannot stage notices: ${stage.error ?? stage.stderr}`,
        "Keep release notice staging independent of generated Wasm.");
      return;
    }
    for (const file of notices) {
      const dir = basename(file.parentPath);
      const source = `packages/${dir}/${file.name}`;
      const asset = file.name.replace(/^NOTICE/, `NOTICE-${dir}`);
      const staged = join(directory, asset);
      if (!existsSync(staged) || !readFileSync(staged).equals(readFileSync(join(ws.root, source)))) {
        ws.report(source, 0, "wasm-release-notice", `Missing or changed release asset ${asset}`,
          "Stage the original notice alongside the release Wasm in scripts/wasm-manifest.mjs.");
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function cliRegistry(ws) {
  const registry = ws.read("packages/cli/src/registry.ts");
  let engines;
  if (registry !== undefined) {
    try {
      engines = [...nodes(parseAst(registry, { lang: "ts" }, "registry.ts"))].find(node =>
        node.type === "VariableDeclarator" && node.id.name === "engines" && node.init?.type === "ObjectExpression")?.init;
    } catch {
      return new Set();
    }
  }
  const entries = new Set(engines?.properties.filter(property =>
    property.value?.type === "CallExpression" && property.value.callee.name === "adapter").map(propertyName));
  for (const [source, file, kit, factory] of [
    [registry, "registry.ts", "brain", "createBrain"],
    [ws.read("packages/cli/src/proof.ts"), "proof.ts", "link", "createLink"],
    [ws.read("packages/cli/src/pdf.ts"), "pdf.ts", "pdf", "createPdf"],
  ]) {
    if (source === undefined) continue;
    try {
      const ast = parseAst(source, { lang: "ts" }, file);
      const binding = ast.body.find(node => node.type === "ImportDeclaration" && node.source.value === `${sdk}${kit}`)
        ?.specifiers.find(specifier => specifier.imported?.name === factory);
      if (binding && [...nodes(ast)].some(node => node.type === "CallExpression" && node.callee.name === binding.local.name)) {
        entries.add(kit);
      }
    } catch {
      return entries;
    }
  }
  return entries;
}

const descriptorKeys = ["name", "description", "inputSchema", "outputSchema", "mode"];
const toolModes = new Set(["read", "inspect", "mutate", "export"]);
const renderers = new Set(["@mayotray/diagram/codecs", "@mayotray/video/ffmpeg"]);

export function interchangeSubpaths(pkg) {
  if (pkg.kind !== "primitive" && pkg.kind !== "composed") return [];
  return Object.entries(pkg.exports ?? {}).filter(([key, target]) =>
    safePath(key) && !key.includes("*") && !/(?:^|\/)(?:node|testing|wasm)(?:\/|$)/.test(key) &&
    !renderers.has(`${pkg.name}${key.slice(1)}`) && hasRuntime(target)).map(([key]) => key);
}

function codecSubpaths({ name, exports }) {
  return Object.keys(exports ?? {}).filter(key => key !== "." &&
    (own(exports, `${key}/tools.json`) || renderers.has(`${name}${key.slice(1)}`)));
}

const mentions = (text, specifier) => new RegExp(`${specifier}(?![\\w/-])`).test(text);

function checkDocsCatalog(ws, published) {
  for (const file of ["README.md", ".agents/skills/mayotray/SKILL.md"]) {
    const text = ws.read(file) ?? "";
    for (const { data, dir } of published) {
      const name = `${sdk}${dir}`;
      if (!mentions(text, name)) ws.report(file, 0, "docs-catalog-sync", `Public package ${name} is not listed`,
        `Add ${name} to the package catalog.`);
      for (const key of codecSubpaths(data)) {
        const specifier = `${name}${key.slice(1)}`;
        if (!mentions(text, specifier)) ws.report(file, 0, "docs-catalog-sync", `Public codec ${specifier} is not listed`,
          `Add ${specifier} to the interchange codec table.`);
      }
    }
    for (const match of text.matchAll(/\b(\d+) public packages\b/g)) {
      if (Number(match[1]) !== published.length) ws.report(file, match.index, "docs-catalog-sync",
        `States ${match[1]} public packages, but the workspace has ${published.length}`, "Correct the stated package count.");
    }
  }
  for (const { path, dir } of published) {
    const file = `${path}/README.md`;
    const install = new RegExp(`\\b(?:npm (?:install|i)|pnpm add) [^\\n]*${sdk}${dir}(?![\\w/-])`);
    if (!install.test(ws.read(file) ?? "")) ws.report(file, 0, "docs-catalog-sync", "README has no npm install command",
      `Add npm install ${sdk}${dir}.`);
  }
}

const schemaDialect = "https://json-schema.org/draft/2020-12/schema";
const schemaMap = ["$defs", "properties", "patternProperties", "dependentSchemas"];
const schemaArray = ["allOf", "anyOf", "oneOf", "prefixItems"];
const schemaSingle = ["items", "contains", "additionalProperties", "propertyNames", "not", "if", "then", "else",
  "unevaluatedItems", "unevaluatedProperties", "contentSchema"];
// Keep descriptor compilation and real SDK dispatch in the slower conformance suite.
let validator;

function checkDtos(schema, path, report) {
  if (!record(schema)) return;
  const object = schema.type === "object" || Array.isArray(schema.type) && schema.type.includes("object");
  if ((object || path.length === 2) && own(schema, "properties") && schema.additionalProperties !== false) {
    report(path, "tools-dto", "Fixed object schema permits unlisted properties", "Set additionalProperties: false on the fixed DTO.");
  }
  for (const key of [...schemaMap, ...schemaArray]) {
    for (const [name, child] of Object.entries(schema[key] ?? {})) checkDtos(child, [...path, key, name], report);
  }
  for (const key of schemaSingle) if (own(schema, key)) checkDtos(schema[key], [...path, key], report);
}

function checkTools(ws, pkg, required) {
  const published = Object.keys(pkg.data.exports ?? {}).filter(key => safePath(key) && !key.includes("*"));
  const codecTools = published.filter(key => key !== "./tools.json" && key.endsWith("/tools.json")).map(key => key.slice(2));
  const files = Array.isArray(pkg.data.files) ? pkg.data.files : [];
  const interchange = interchangeSubpaths(pkg.data);
  for (const key of interchange) {
    const catalog = `${key}/tools.json`;
    if (pkg.data.exports[catalog] !== catalog) {
      pkg.report(["exports", key], "interchange-catalog-sync", `${key} is missing its companion ${catalog} export`,
        `Set exports[${JSON.stringify(catalog)}] to ${JSON.stringify(catalog)} and publish the catalog.`);
    }
  }
  const relativePaths = new Set([
    ...codecTools,
    ...interchange.map(key => `${key.slice(2)}/tools.json`),
    ...files.filter(file => typeof file === "string" && /^[\w-]+\/tools\.json$/.test(file)),
    ...ws.files(pkg.path, file => file.endsWith("/tools.json")).map(file => file.slice(pkg.path.length + 1))
      .filter(file => !/^(?:test|src|scripts)\//.test(file)),
  ]);
  if (published.includes("./tools.json")) relativePaths.add("tools.json");
  if (required) relativePaths.add("tools.json");
  for (const relative of [...relativePaths].sort()) {
    const file = `${pkg.path}/${relative}`;
    if (ws.read(file) === undefined) {
      ws.report(file, 0, "tools-missing", `Missing ${sdk}${pkg.dir}/${relative} tool descriptors`,
        `Add ${relative} with a non-empty array of data-only tool descriptors.`);
      continue;
    }
    const doc = jsonDoc(ws, file);
    if (!doc) continue;
    const path = `./${relative}`;
    const targets = [...exportLeaves(pkg.data.exports?.[path])].map(({ target }) => target);
    if (!targets.length || targets.some(target => target !== path)) {
      pkg.report(["exports", path], "tools-export", `${relative} exists but is not publicly exported`,
        `Set exports[${JSON.stringify(path)}] to ${JSON.stringify(path)}.`);
    }
    if (Array.isArray(pkg.data.files) && !pkg.data.files.some(entry => typeof entry === "string" &&
        (wildcardMatch(entry, relative) || relative.startsWith(`${entry.replace(/\/$/, "")}/`)))) {
      pkg.report(["files"], "tools-export", `${relative} is excluded from the published files list`,
        `Include ${relative} in package.json files.`);
    }
    if (!Array.isArray(doc.data) || !doc.data.length) {
      doc.report([], "tools-shape", "Tool descriptor manifest must be a non-empty array",
        "List descriptors with exactly name, description, inputSchema, outputSchema and mode.");
      continue;
    }
    doc.checkDuplicateKeys("tools-shape");
    const prefix = `mayotray.${pkg.dir}.${relative.slice(0, -"tools.json".length).replaceAll("/", ".")}`;
    const names = new Set();
    for (const [index, tool] of doc.data.entries()) {
      if (!record(tool) || Object.keys(tool).length !== descriptorKeys.length || !descriptorKeys.every(key => own(tool, key))) {
        doc.report([index], "tools-shape", "Tool descriptor does not have exactly five required keys",
          "Use only name, description, inputSchema, outputSchema, and mode.");
        continue;
      }
      if (typeof tool.name !== "string" || !tool.name.startsWith(prefix) ||
          !/^[a-z][A-Za-z0-9]*$/.test(tool.name.slice(prefix.length)) || names.has(tool.name)) {
        doc.report([index, "name"], "tools-name", `Invalid or duplicate tool name ${JSON.stringify(tool.name)}`,
          `Use a unique ${prefix}<verb> name.`);
      }
      names.add(tool.name);
      if (typeof tool.description !== "string" || !tool.description.trim()) {
        doc.report([index, "description"], "tools-description", "Tool description is empty or not a string",
          "Describe the tool's operation and boundary in a non-empty string.");
      }
      if (!toolModes.has(tool.mode)) {
        doc.report([index, "mode"], "tools-mode", `Invalid tool mode ${JSON.stringify(tool.mode)}`,
          "Use read, inspect, mutate, or export.");
      }
      for (const key of ["inputSchema", "outputSchema"]) {
        const schema = tool[key];
        if (!record(schema) || own(schema, "$schema") && schema.$schema !== schemaDialect) {
          doc.report([index, key], "tools-schema", `${key} is not a draft 2020-12 JSON Schema object`,
            "Use a JSON Schema object with the 2020-12 dialect.");
          continue;
        }
        validator ??= new Ajv2020({ strict: false, validateFormats: false });
        if (!validator.validateSchema(schema)) {
          const { instancePath, message } = validator.errors[0];
          const segments = instancePath.split("/").slice(1).map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
          doc.report([index, key, ...segments], "tools-schema", `${key}${instancePath} ${message}`,
            "Correct the reported JSON Schema keyword or value.");
          continue;
        }
        checkDtos(schema, [index, key], doc.report);
      }
    }
  }
}

const workflow = ".github/workflows/ci.yml";
const packedCommand = /^(?:[A-Z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)*pnpm\s+--filter\s+(["']?)(@mayotray\/[\w-]+)\1(?:\s+--fail-if-no-match)?\s+(?:run\s+)?(test:packed(?::[\w-]+)*)(?:\s+#.*)?$/;

function ciCommands(source) {
  const commands = [];
  let runIndent;
  for (const line of source.split(/\r?\n/)) {
    const text = line.trimStart();
    if (!text || text.startsWith("#")) continue;
    const indent = line.length - text.length;
    if (indent <= runIndent) runIndent = undefined;
    const run = /^(-\s+)?run:\s+(.+)$/.exec(text);
    if (run && /^[|>][-+]?$/.test(run[2].trim())) {
      runIndent = indent + (run[1]?.length ?? 0);
    } else if (run || runIndent !== undefined) {
      commands.push((run?.[2] ?? text).trimEnd());
    }
  }
  return commands;
}

export function checkContracts(ws, packages) {
  const root = jsonDoc(ws, "package.json");
  if (root && record(root.data)) checkManifest(ws, { ...root, path: "." });
  checkReleaseNotices(ws);
  const published = [...packages.values()].filter(pkg => pkg.path.startsWith("packages/") && pkg.data.private !== true);
  checkDocsCatalog(ws, published);
  const versions = Map.groupBy(published, pkg => pkg.data.version);
  const release = [...versions].sort((a, b) => b[1].length - a[1].length)[0]?.[0];
  const blood = parsePinnedBlood(ws.read("scripts/wasm-manifest.mjs") ?? "");
  const installer = parseInstallerBlood(ws.read("scripts/install-blood.sh") ?? "");
  if (blood && installer && blood !== installer) {
    ws.report("scripts/install-blood.sh", 0, "pkg-blood-pin",
      `install-blood.sh version ${installer} does not match toolchain.blood ${blood}`,
      `Set version=${blood} in scripts/install-blood.sh to match scripts/wasm-manifest.mjs.`);
  }
  const scheme = blood && installer === blood ? parseReleaseVersion(release) : undefined;
  if (blood && installer === blood && (!scheme || scheme.blood !== blood)) {
    for (const pkg of published) {
      pkg.report(["version"], "pkg-version-scheme",
        `${pkg.data.name} must be ${blood}-rev.N, not a plain Blood version or a separate npm number`,
        `Set version to "${blood}-rev.1" or the next ${blood}-rev.N and never publish ${blood}.`);
    }
  }
  for (const name of Object.keys(root?.data?.devDependencies ?? {})) {
    if (name.startsWith(sdk)) root.report(["devDependencies", name], "pkg-root-sdk-dependency",
      `Root devDependencies declares ${name}`, "Declare it in the workspace package that uses it.");
  }
  const registry = cliRegistry(ws);
  const license = mitTerms(ws.read("LICENSE"));
  const bloodDirs = ws.dirs("blood");
  const commands = ciCommands(ws.read(workflow) ?? "");
  const packedCommands = new Set(commands.map(line => packedCommand.exec(line)).filter(Boolean)
    .map(match => `${match[2]} ${match[3]}`));
  if (root?.data?.scripts?.build && ws.read(workflow) !== undefined) {
    const build = commands.findIndex(line => /^pnpm build(?: &&|$)/.test(line));
    const manifest = commands.indexOf("pnpm wasm:manifest");
    for (const [command, file] of [["verify:consumer-dts", "verify-consumer-dts"], ["verify:eager-v8", "verify-eager-v8"]]) {
      const verify = commands.indexOf(`pnpm ${command}`);
      if (root.data.scripts[command] !== `node scripts/${file}.mjs` || !ws.read(`scripts/${file}.mjs`) ||
          build < 0 || verify <= build || command === "verify:eager-v8" && (manifest <= build || verify <= manifest)) {
        ws.report(workflow, 0, "post-build-ci", `Missing or misplaced pnpm ${command}`,
          "Run the consumer and eager Wasm verifiers after pnpm build, with the manifest generated before eager compilation.");
      }
    }
  }
  const primitives = new Set(
    published.filter(pkg => pkg.data.kind === "primitive" &&
      ws.read(`blood/mayotray_${pkg.dir}/package.blood`) !== undefined).map(pkg => `mayotray.${pkg.dir}`),
  );
  for (const pkg of packages.values()) {
    const { dir, path, data, report } = pkg;
    if (!path.startsWith("packages/")) continue;
    for (const script of Object.keys(data.scripts ?? {})) {
      if ((script === "test:packed" || script.startsWith("test:packed:")) && !packedCommands.has(`${data.name} ${script}`)) {
        report(["scripts", script], "pkg-packed-ci", `${data.name} ${script} is not run in ${workflow}`,
          `Add a CI step with pnpm --filter ${data.name} ${script}.`);
      }
    }
    if (data.private === true) continue;
    pkg.checkDuplicateKeys("pkg-manifest");
    if (own(data, "private") && typeof data.private !== "boolean") {
      report(["private"], "pkg-manifest", "private must be a boolean", "Set private to true or false, without quotes.");
    }
    if (data.name !== `${sdk}${dir}`) report(["name"], "pkg-name", `Expected package name ${sdk}${dir}`, `Set name to "${sdk}${dir}".`);
    const nonempty = value => typeof value === "string" && value.trim().length !== 0;
    if (!nonempty(data.version) || data.version !== release) {
      report(["version"], "pkg-version-uniform", `${data.name} must share the public package release version`,
        nonempty(release) ? `Set version to "${release}" across all public packages.` : "Set one version across all public packages.");
    }
    if (scheme && data.blood !== blood) {
      report(["blood"], "pkg-blood-field", `${data.name} must record Blood toolchain ${blood}`,
        `Set blood to "${blood}".`);
    }
    if (!nonempty(data.description)) {
      report(["description"], "pkg-description", "Public package has no description", "Add a non-empty package description.");
    }
    const shipsWasm = [...exportLeaves(data.exports)].some(({ target }) => typeof target === "string" && target.endsWith(".wasm")) ||
      Array.isArray(data.files) && data.files.some(file => typeof file === "string" && file.endsWith(".wasm"));
    if (shipsWasm) {
      const source = dir === "sheet" ? "blood/mayotray_sheet/NOTICE" : `${path}/NOTICE`;
      if (!nonempty(ws.read(source)) || !Array.isArray(data.files) || !data.files.includes("NOTICE")) {
        report(["files"], "wasm-notice-complete", `Missing or unpublished ${source}`,
          "Include a non-empty NOTICE and list NOTICE in package.json files.");
      }
      if (dir === "sheet" && (!nonempty(ws.read(`${path}/NOTICE-blood`)) || !Array.isArray(data.files) ||
          !data.files.includes("NOTICE-blood"))) {
        report(["files"], "wasm-notice-complete", "Missing Sheet runtime attribution", "Ship the supplemental NOTICE-blood.");
      }
    }
    if (!nonempty(data.repository) && !nonempty(data.repository?.url)) {
      report(["repository"], "pkg-public-contract", "Public package has no repository URL", "Declare repository with a URL.");
    }
    if (!nonempty(data.engines?.node)) {
      report(["engines"], "pkg-public-contract", "Public package has no Node engine range", "Declare engines.node.");
    }
    if (data.exports?.["./package.json"] !== "./package.json") {
      report(["exports", "./package.json"], "pkg-public-contract", "Public package does not export its package.json",
        'Set exports["./package.json"] to "./package.json".');
    }
    const text = ws.read(`${path}/LICENSE`);
    if (!/^MIT License\s+Copyright \(c\) \d{4}[^\r\n]*\S/m.test(text ?? "") || !license || !mitTerms(text)?.startsWith(license)) {
      ws.report(`${path}/LICENSE`, 0, "pkg-mit-text", "Missing the full MIT grant, notice, or disclaimer",
        "Copy the MIT license text from the repository LICENSE and keep any third-party notices.");
    }
    const readme = ws.read(`${path}/README.md`) ?? "";
    const trust = /^## Trust Boundary[ \t]*\r?\n([\s\S]*?)(?=^#{1,2}[ \t]|$(?![\s\S]))/m.exec(readme);
    if (!trust?.[1].trim()) ws.report(`${path}/README.md`, trust?.index, "pkg-trust-boundary", "Missing README Trust Boundary prose",
      "Add a ## Trust Boundary section describing SDK guarantees and host responsibilities.");
    if (!kinds.has(data.kind) && !(infra.has(dir) && data.kind === undefined)) {
      report(["kind"], "pkg-kind", `Invalid or missing SDK kind ${JSON.stringify(data.kind)}`,
        "Set kind to primitive, composed, or cli.");
    }
    for (const scope of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies", "bundledDependencies", "bundleDependencies"]) {
      const dependencies = data[scope];
      const entries = Array.isArray(dependencies) ? dependencies.map((name, index) => [String(index), name]) :
        Object.entries(dependencies ?? {});
      for (const [name, version] of entries) {
        const dependency = Array.isArray(dependencies) ? version : name;
        if (mcp.test(dependency) || typeof version === "string" && version.startsWith("npm:") && mcp.test(version.slice(4))) {
          report([scope, name], "pkg-mcp", `Public package declares an MCP dependency: ${dependency}`,
            "Move MCP dependencies and integration to an external host or an example.");
        }
      }
    }

    const domain = data.kind === "primitive" || data.kind === "composed";
    if (domain) {
      const stem = `mayotray_${dir}`;
      for (const expected of [stem, `${stem}_wasm`]) {
        if (ws.read(`blood/${expected}/package.blood`) === undefined) {
          report(["kind"], "pkg-blood-pair", `${sdk}${dir} has no blood/${expected}/package.blood`,
            `Add the matching pure Blood package under blood/${expected}.`);
        }
      }
      const codecs = bloodDirs.filter(name => name.startsWith(`${stem}_`) && name.endsWith("_wasm"))
        .map(name => name.slice(stem.length + 1, -5).replaceAll("_", "/")).filter(Boolean);
      if (dir === "sheet" || dir === "table") {
        codecs.push("csv");
        if (!hasRuntime(data.exports?.["./csv"])) report(["exports"], "pkg-exports", "Missing ./csv JavaScript export",
          "Add ./csv with JavaScript and declaration targets.");
        for (const expected of ["mayotray_csv", "mayotray_csv_wasm"]) {
          if (ws.read(`blood/${expected}/package.blood`) === undefined) report(["kind"], "pkg-blood-pair",
            `Missing shared CSV engine package ${expected}`, `Add blood/${expected}/package.blood.`);
        }
      }
      const command = `blood pkg add --path blood/${stem} --name mayotray.${dir} github:mayotray/mayotray@v${data.version}`;
      const install = [...readme.matchAll(/^```(?:sh|bash|shell)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)]
        .flatMap(([, block]) => block.split(/\r?\n/).map(line => line.trim()));
      if (!install.includes(command)) ws.report(`${path}/README.md`, readme.indexOf("blood pkg add"), "pkg-blood-install",
        "README lacks its exact flag-first Blood installation command", `Use ${command}`);
      if (codecs.includes("csv")) {
        const csv = `blood pkg add --path blood/mayotray_csv --name mayotray.csv github:mayotray/mayotray@v${data.version}`;
        if (!install.includes(csv)) ws.report(`${path}/README.md`, readme.indexOf("mayotray.csv"), "pkg-blood-install",
          "README lacks the shared CSV installation command", `Use ${csv}`);
      }
      for (const codec of ["", ...codecs]) {
        const key = `.${codec ? `/${codec}` : ""}/node`;
        if (!hasRuntime(data.exports?.[key])) report(["exports", key], "pkg-node-loader", `Missing ${key} JavaScript loader export`,
          `Add ${key} with a JavaScript target and matching declaration target.`);
      }
      if (!registry.has(dir) || !own(packages.get(`${sdk}cli`)?.data.dependencies, data.name)) {
        report(["kind"], "pkg-cli-registry", `${sdk}${dir} has no CLI adapter or runtime dependency`,
          `Register ${dir} in packages/cli/src/registry.ts and add ${sdk}${dir} to CLI dependencies.`);
      }
      if (data.kind === "composed") {
        if (!Array.isArray(data.composes) || !data.composes.length) report(["composes"], "pkg-composes",
          "Composed SDK must name at least one real primitive", "Declare a non-empty composes array of mayotray.<primitive> IDs.");
        else for (const [index, id] of data.composes.entries()) {
          if (!primitives.has(id) || data.composes.indexOf(id) !== index) report(["composes", index], "pkg-composes",
            `Invalid or duplicate composition target ${JSON.stringify(id)}`, "List each real primitive ID once; do not list a composed SDK or a Wasm wrapper.");
        }
      }
    }
    checkTools(ws, pkg, domain || dir === "host");
  }
  return Object.values(root?.data?.scripts ?? {}).join("\n");
}
