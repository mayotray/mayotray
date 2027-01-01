import { isBuiltin, SourceMap } from "node:module";
import { dirname, matchesGlob, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, transformSync } from "rolldown/utils";
import { exportLeaves, publicExport, wildcardMatch } from "./check-fast.contracts.mjs";

export const scriptFile = path => /\.[cm]?[jt]sx?$/.test(path);
const nodeOnly = key => key === "./testing" || key.startsWith("./testing/") || /\/node(?:\/|$)/.test(key);
const browserExceptions = new Set(["cli", "cloudflare"]);
const hostTerm = /(?:^|[^a-z0-9])(?:cloud[_-]?flare|workerd|durable[_-]?objects?|provider[_-]?sdk|host[_-]?runtime)(?![a-z0-9])/i;
const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const hostReference = token => hostTerm.test(token.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
const hostFix = "Move provider- and consumer-specific code to the host adapter or an example.";
const nodeFix = "Use a browser API, accept the value from the caller, or move this code behind a /node export.";
const globals = ["process", "Buffer", "__dirname", "__filename", "require"];
const globalObjects = new Set(["globalThis", "global", "self", "window"]);
const probe = "__mayotray_check_fast_ambient_";
const globalProbe = Object.fromEntries(globals.map(name => [name, `${probe}${name}`]));

export function* nodes(node, ancestors) {
  if (!node || typeof node.type !== "string") return;
  yield node;
  ancestors?.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) yield* nodes(child, ancestors);
    } else if (value && typeof value === "object") {
      yield* nodes(value, ancestors);
    }
  }
  ancestors?.pop();
}

function stringValue(node, partial = false) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && (partial || node.expressions.length === 0)) {
    return node.quasis.map(part => part.value.cooked).join("*");
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = stringValue(node.left, partial);
    const right = stringValue(node.right, partial);
    if (left !== undefined && right !== undefined || partial && (left !== undefined || right !== undefined)) {
      return (left ?? "*") + (right ?? "*");
    }
  }
}

export const propertyName = node => node?.computed ? stringValue(node.property ?? node.key) :
  (node?.property ?? node?.key)?.name ?? stringValue(node?.property ?? node?.key);

function importMeta(node, name) {
  return node?.type === "MemberExpression" && node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" && propertyName(node) === name;
}

const expressionWrappers = new Set(["ChainExpression", "ParenthesizedExpression", "TSAsExpression",
  "TSNonNullExpression", "TSTypeAssertion", "TSSatisfiesExpression", "TSInstantiationExpression"]);
function unwrap(node) {
  while (expressionWrappers.has(node?.type)) node = node.expression;
  return node;
}

function moduleUrl(node) {
  if (node.type !== "NewExpression" || !importMeta(unwrap(node.arguments[1]), "url")) return false;
  const callee = unwrap(node.callee);
  return callee.name === "URL" || callee.type === "MemberExpression" &&
    globalObjects.has(callee.object.name) && propertyName(callee) === "URL";
}

function unguardedInitializer(node, ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i];
    const child = ancestors[i + 1] ?? node;
    if (parent.type === "TryStatement" && parent.block === child && parent.handler &&
        ![...nodes(parent.handler.body)].some(item => item.type === "ThrowStatement")) return false;
    if (parent.type === "PropertyDefinition" && !parent.static && parent.value === child) return false;
    if (/^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(parent.type)) {
      let outer = i - 1;
      while (expressionWrappers.has(ancestors[outer]?.type)) outer--;
      const call = ancestors[outer];
      if (parent.generator || call?.type !== "CallExpression" || unwrap(call.callee) !== parent) return false;
    }
  }
  return true;
}

function moduleSource(node) {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "TSImportType":
    case "ImportExpression":
      return node.source;
    case "TSExternalModuleReference":
      return node.expression;
    case "CallExpression":
      if (node.callee.name === "require" || importMeta(node.callee, "resolve") ||
          node.callee.object?.name === "require" && propertyName(node.callee) === "resolve") return node.arguments[0];
      break;
    case "NewExpression":
      if (moduleUrl(node)) return node.arguments[0];
      break;
  }
}

function relativeTarget(ws, file, specifier) {
  if (specifier.startsWith("file:")) {
    try { return relative(ws.root, fileURLToPath(specifier)).replaceAll("\\", "/"); } catch { return undefined; }
  }
  if (/^\//.test(specifier)) return relative(ws.root, specifier).replaceAll("\\", "/");
  if (/^\.{1,2}[/\\]/.test(specifier)) {
    return posix.join(dirname(file), specifier.replaceAll("\\", "/")).split(/[?#]/)[0];
  }
}

function runtimeModule(file) {
  return file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
}

function parseSource(ws, file, code) {
  const result = parseSync(file, code);
  if (!result.errors.length) return result;
  for (const err of result.errors) ws.report(file, err.labels[0]?.start, "js-syntax", err.message, "Correct the source syntax.");
}

function checkSuppression(ws, file, comment) {
  const suppression = /^[ \t]*\*?[ \t]*(@ts-(?:ignore|nocheck))\b/m.exec(comment.value);
  if (suppression) ws.report(file, comment.start + 2 + suppression.index, "js-ts-suppression",
    `${suppression[1]} hides TypeScript errors`, "Fix the type error or use a narrowly scoped @ts-expect-error with a reason.");
}

function checkDebugger(ws, file, node) {
  if (node.type === "DebuggerStatement") ws.report(file, node.start, "js-debugger",
    "Committed debugger statement", "Remove the debugger statement.");
}

const rpcBases = new Set(["DurableObject", "WorkerEntrypoint", "RpcTarget"]);
function rpcClassCheck(ws) {
  const parents = new Map();
  const candidates = [];
  const key = (file, name) => `${runtimeModule(file)}:${name}`;
  function visit(file, node) {
    if (node.type === "ImportDeclaration") {
      const target = relativeTarget(ws, file, node.source.value);
      for (const spec of node.specifiers) {
        const name = spec.imported?.name ?? spec.imported?.value ?? "default";
        if (target) parents.set(key(file, spec.local.name), key(target, name));
        if (node.source.value === "cloudflare:workers" && rpcBases.has(name)) parents.set(key(file, spec.local.name), name);
      }
    }
    if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "ClassDeclaration") {
      parents.set(key(file, "default"), key(file, node.declaration.start));
    }
    if (node.type === "VariableDeclarator" && node.id.name && node.init?.type === "ClassExpression") {
      parents.set(key(file, node.id.name), key(file, node.init.start));
    }
    if (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") return;
    const base = unwrap(node.superClass);
    if (!base) return;
    const name = base.name ?? propertyName(base);
    const parent = rpcBases.has(name) ? name : key(file, name);
    parents.set(key(file, node.start), parent);
    if (node.id) parents.set(key(file, node.id.name), parent);
    for (const member of node.body.body) {
      if (member.type !== "MethodDefinition" || member.static || member.key.type === "PrivateIdentifier" ||
          member.kind === "constructor" || !member.value.body) continue;
      if (member.accessibility === "private" || propertyName(member) === "trace") candidates.push({ file, member, parent });
    }
  }
  function check() {
    for (const { file, member, parent } of candidates) {
      const seen = new Set();
      let base = parent;
      while (parents.has(base) && !seen.has(base)) {
        seen.add(base);
        base = parents.get(base);
      }
      if (!rpcBases.has(base)) continue;
      if (propertyName(member) === "trace" && base !== "RpcTarget") ws.report(file, member.start, "cloudflare-rpc-reserved",
        `trace is a reserved ${base} entrypoint`, "Rename the RPC method or use a JavaScript #private helper.");
      else if (member.accessibility === "private") ws.report(file, member.start, "cloudflare-rpc-private",
        `TypeScript private method ${propertyName(member) ?? "(computed)"} remains on the ${base} RPC prototype`,
        "Use a JavaScript #private method or a module-local function.");
    }
  }
  return { visit, check };
}

function checkAmbient(ws, file, code, identifiers) {
  if (!identifiers.size) return;
  const result = transformSync(file, code, { define: globalProbe, sourcemap: true });
  if (result.errors.length) return;
  const map = new SourceMap(result.map);
  const originalLines = code.split("\n");
  for (const [line, text] of result.code.split("\n").entries()) {
    for (const token of text.matchAll(new RegExp(`\\b${probe}(\\w+)\\b`, "g"))) {
      const name = token[1];
      if (!identifiers.has(name)) continue;
      const original = map.findEntry(line, token.index).originalLine;
      if (original === undefined) continue;
      const offset = originalLines.slice(0, original).reduce((sum, part) => sum + part.length + 1, 0);
      ws.report(file, offset, "js-browser-node", `Browser source references the Node global ${name}`, nodeFix);
    }
  }
}

function checkReference(ws, packages, file, specifier, start, owner, isBrowserNode, requireDependency = false) {
  const target = relativeTarget(ws, file, specifier);
  const sibling = /^packages\/([^/]+)(?:\/|$)/.exec(target ?? "")?.[1];
  if (sibling !== undefined && owner?.path !== `packages/${sibling}`) {
    ws.report(file, start, "js-private-sibling", `${specifier} crosses into sibling packages/${sibling}`,
      `Import from @mayotray/${sibling}'s public exports instead.`);
  }
  const named = /^(@mayotray\/[^/]+)(?:\/(.+))?$/.exec(specifier);
  const subpath = named?.[2] ? `./${named[2]}` : ".";
  if (named) {
    const candidates = named[1].includes("*") ? [...packages.values()].filter(peer =>
      peer.data.private !== true && wildcardMatch(named[1], peer.data.name)) : [packages.get(named[1])];
    if (requireDependency && named[1] !== owner.data.name && !dependencyFields.some(field =>
      Object.hasOwn(owner.data[field] ?? {}, named[1]))) {
      ws.report(file, start, "js-undeclared-sdk-dependency", `${specifier} has no declaration in ${owner.file}`,
        named[1].includes("*") ? "Use literal package names so each dependency can be checked." :
          `Declare ${named[1]} in the appropriate dependency field in ${owner.file}.`);
    }
    if (!candidates.some(candidate => candidate && (candidate.data.private !== true ||
        candidate.path.startsWith("examples/") && (owner === candidate || owner?.dir === "stress-tear")) &&
        publicExport(candidate.data.exports, subpath.replaceAll("*", "__dynamic__")))) {
      ws.report(file, start, "js-private-export", `${specifier} does not resolve to a public mayotray export`,
        "Import a declared public subpath or expose a supported API in the owning package.");
    }
  }
  if (isBrowserNode && (specifier.startsWith("node:") || isBuiltin(specifier) || specifier === "@types/node" ||
      target && isBrowserNode(target) || named && (nodeOnly(subpath) ||
        packages.get(named[1])?.data.exports?.[subpath]?.browser === null))) {
    ws.report(file, start, "js-browser-node", `Browser source references Node-only ${specifier}`, nodeFix);
  }
}

function checkReferenceComment(comment, reference) {
  const match = comment.type === "Line" && /^\/\s*<reference\s+(path|types)=["']([^"']+)["']/.exec(comment.value);
  if (match) reference(match[1] === "types" && match[2] === "node" ? "@types/node" : match[2], comment.start);
}

function checkModuleReference(node, reference) {
  const source = moduleSource(node);
  const specifier = stringValue(source, true);
  if (specifier !== undefined) reference(specifier, source.start);
}

const wasmCompilerFiles = new Set(["packages/host/src/build.ts", "packages/host/src/wasm-abi.ts"]);
function checkSdkSource(ws, packages, file, node) {
  if (file.startsWith("packages/diagram/src/") && node.type === "MemberExpression" &&
      (["measureText", "getBBox", "getComputedTextLength", "getBoundingClientRect"].includes(propertyName(node)) ||
       propertyName(node) === "now" && ["performance", "Date"].includes(node.object.name))) {
    ws.report(file, node.start, "sdk-diagram-ambient", "Diagram output depends on ambient metrics or a clock",
      "Use the measured scene and deterministic work limits.");
  }
  if (node.type === "NewExpression" && !wasmCompilerFiles.has(file)) {
    const callee = unwrap(node.callee);
    const receiver = unwrap(callee.object);
    if (callee.type === "MemberExpression" && propertyName(callee) === "Module" &&
        (receiver?.name === "WebAssembly" || receiver?.type === "MemberExpression" &&
          globalObjects.has(receiver.object.name) && propertyName(receiver) === "WebAssembly")) {
      ws.report(file, node.start, "sdk-wasm-module", "SDK constructs a raw WebAssembly.Module",
        "Use compileBuild or resolveBuild from @mayotray/host.");
    }
  }
  if (node.type !== "Literal" && node.type !== "TemplateLiteral" && node.type !== "BinaryExpression") return;
  const label = /^(@mayotray\/[\w-]+)@(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/.exec(stringValue(node) ?? "");
  if (label) {
    const version = packages.get(label[1])?.data.version;
    if (version !== undefined && label[2] !== version) {
      ws.report(file, node.start, "sdk-build-version", `${label[0]} does not match ${label[1]}'s package.json version ${version}`,
        `Use ${label[1]}@${version}.`);
    }
  }
}

function checkAuthorize(ws, file, program) {
  const entries = [...nodes(program)];
  const aliases = new Map(entries.filter(node => node.type === "TSTypeAliasDeclaration")
    .map(node => [node.id.name, node.typeAnnotation]));
  function expand(type, seen = new Set()) {
    const alias = type?.type === "TSTypeReference" && aliases.get(type.typeName.name);
    return alias && !seen.has(alias) ? expand(alias, new Set(seen).add(alias)) : type;
  }
  function hasVoid(type, seen = new Set()) {
    const expanded = expand(type);
    if (!expanded || seen.has(expanded)) return false;
    seen.add(expanded);
    return [...nodes(expanded)].some(node => node.type === "TSVoidKeyword" ||
      node.type === "TSTypeReference" && aliases.has(node.typeName.name) && hasVoid(aliases.get(node.typeName.name), seen));
  }
  function callbackHasVoid(type) {
    const expanded = expand(type);
    if (expanded?.type === "TSUnionType" || expanded?.type === "TSIntersectionType") {
      return expanded.types.some(callbackHasVoid);
    }
    return expanded?.type === "TSFunctionType" && hasVoid(expanded.returnType);
  }
  for (const node of entries) {
    const name = node.key ?? node.id;
    const hook = propertyName(node) ?? node.id?.name;
    if (hook !== "authorize" && hook !== "authorizeOperation") continue;
    const returns = node.returnType ?? node.value?.returnType ?? node.init?.returnType;
    if (hasVoid(returns) || callbackHasVoid((node.typeAnnotation ?? name?.typeAnnotation)?.typeAnnotation)) {
      ws.report(file, name.start, "host-authorize-void",
        `${hook} permits a void result instead of requiring a decision`, "Return boolean or Promise<boolean>.");
    }
  }
}

const functionNode = node => /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node.type);
function durableKitCheck(ws) {
  const modules = new Map();
  function moduleAt(file, program) {
    if (!modules.has(file)) {
      program ??= parseSource(ws, file, ws.read(file))?.program;
      const bindings = new Map();
      function bind(name, value) {
        bindings.set(name, bindings.has(name) ? undefined : value);
      }
      for (const node of nodes(program)) {
        if (node.type === "VariableDeclaration" && node.kind === "const") {
          for (const { id, init } of node.declarations) if (id.name) bind(id.name, init);
        }
        if (node.type === "FunctionDeclaration" && node.body && node.id) bind(node.id.name, node);
        if (node.type === "ImportDeclaration" && node.importKind !== "type") {
          for (const specifier of node.specifiers) {
            if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              bind(specifier.local.name, { source: node.source.value, name: specifier.imported.name });
            }
          }
        }
      }
      modules.set(file, bindings);
    }
    return modules.get(file);
  }
  function binding(file, name) {
    const entry = moduleAt(file).get(name);
    if (typeof entry?.source !== "string") return [file, entry];
    if (entry.source === "@mayotray/host" && entry.name === "createDurableHost") return [file, entry];
    const target = relativeTarget(ws, file, entry.source);
    if (target?.startsWith(`${file.split("/").slice(0, 3).join("/")}/`)) {
      const resolved = [target, target.replace(/\.([cm]?)js$/, ".$1ts"), `${target}.ts`]
        .find(candidate => ws.read(candidate) !== undefined);
      if (resolved) return [resolved, moduleAt(resolved).get(entry.name)];
    }
    return [file, undefined];
  }
  function* objects(file, expr, seen = new Set()) {
    expr = unwrap(expr);
    if (!expr || seen.has(expr)) {
      yield [file, undefined];
      return;
    }
    seen = new Set(seen).add(expr);
    if (expr.type === "ObjectExpression") yield [file, expr];
    else if (expr.type === "Identifier") yield* objects(...binding(file, expr.name), seen);
    else if (expr.type === "ConditionalExpression") {
      yield* objects(file, expr.consequent, seen);
      yield* objects(file, expr.alternate, seen);
    } else if (expr.type === "CallExpression" && unwrap(expr.callee).type === "Identifier") {
      const [defFile, fn] = binding(file, unwrap(expr.callee).name);
      if (fn && functionNode(fn) && !seen.has(fn)) {
        if (fn.body.type !== "BlockStatement") {
          yield* objects(defFile, fn.body, new Set(seen).add(fn));
          return;
        }
        const ancestors = [];
        const returns = [];
        for (const node of nodes(fn.body, ancestors)) {
          if (node.type === "ReturnStatement" && !ancestors.some(functionNode)) returns.push(node.argument);
        }
        if (returns.length) {
          for (const value of returns) yield* objects(defFile, value, new Set(seen).add(fn));
          return;
        }
      }
      yield [file, undefined];
    } else yield [file, undefined];
  }
  function property(file, object, key, seen = new Set()) {
    if (!object || seen.has(object)) return;
    seen = new Set(seen).add(object);
    for (const prop of object.properties.toReversed()) {
      if (propertyName(prop) === key) return [file, prop.value];
      if (prop.type === "SpreadElement") {
        const matches = [...objects(file, prop.argument)].map(([path, spread]) => property(path, spread, key, seen));
        if (matches.length === 1 && matches[0]) return matches[0];
      }
    }
  }
  function hasDiff(file, kit) {
    return [...objects(file, kit)].every(([path, object]) => ["validateDiff", "countDiff"].some(key => {
      const value = unwrap(property(path, object, key)?.[1]);
      return value && value.type !== "Literal" && value.name !== "undefined";
    }));
  }
  return (file, program) => {
    if (!ws.read(file).includes("createDurableHost")) return;
    const bindings = moduleAt(file, program);
    const namespaces = new Set(program.body.filter(node => node.type === "ImportDeclaration" &&
      node.source.value === "@mayotray/host").flatMap(node =>
      node.specifiers.filter(specifier => specifier.type === "ImportNamespaceSpecifier").map(specifier => specifier.local.name)));
    const entries = [...nodes(program)];
    const binds = entries.some(node => node.type === "CallExpression" && node.callee.name === "bindStore");
    for (const node of entries) {
      if (node.type !== "CallExpression") continue;
      const callee = unwrap(node.callee);
      if (callee.name !== "createDurableHost" &&
          bindings.get(callee.name)?.name !== "createDurableHost" &&
          !(namespaces.has(callee.object?.name) && propertyName(callee) === "createDurableHost")) continue;
      if (!binds && /^packages\/[^/]+\/src\//.test(file) &&
          unwrap(node.arguments[0])?.properties?.some(prop => prop.type === "SpreadElement")) {
        ws.report(file, node.start, "sdk-store-binding", "Object spread drops authorization methods on a class prototype",
          "Spread bindStore(store) from @mayotray/host.");
      }
      if ([...objects(file, node.arguments[0])].every(([path, object]) => {
        const kit = property(path, object, "kit");
        return kit ? hasDiff(...kit) : path === "packages/cloudflare/src/facet.ts" &&
          object?.properties.length === 2 && object.properties[0].type === "SpreadElement" &&
          object.properties[0].argument.callee?.name === "bindStore" && propertyName(object.properties[1]) === "brain";
      })) continue;
      ws.report(file, node.start, "sdk-durable-diff", "createDurableHost kit does not provide validateDiff or countDiff",
        "Supply a kit that validates or counts mutation diffs.");
    }
  };
}

const sharedBuilder = "scripts/build-wasm-shared.mjs";
const csvBuilder = "scripts/build-csv-wasm.mjs";
function checkWasmBuilder(ws, file, program) {
  const fix = `Declare the artifacts and call buildWasm from ${sharedBuilder}.`;
  const builder = /^packages\/[^/]+\/scripts\/build-[^/]*wasm\.[cm]?[jt]s$/.test(file);
  const bindings = new Set();
  let delegates = false;
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration") continue;
    const target = relativeTarget(ws, file, node.source.value);
    if (target === csvBuilder) delegates = true;
    if (target === sharedBuilder) for (const { local } of node.specifiers) bindings.add(local.name);
  }
  for (const node of nodes(program)) {
    if (node.type === "CallExpression" && bindings.has(node.callee.name ?? node.callee.object?.name)) delegates = true;
    const text = stringValue(node, true) ?? "";
    if (/wasm32-unknown-unknown|--export-memory/.test(text) || builder && /^(?:node:)?child_process$/.test(text)) {
      ws.report(file, node.start, "wasm-shared-builder", `Package script builds Wasm itself with ${JSON.stringify(text)}`, fix);
    }
  }
  if (builder && !delegates) ws.report(file, 0, "wasm-shared-builder",
    `Wasm builder does not delegate to ${sharedBuilder} or ${csvBuilder}`, fix);
}

const execFileMethods = new Set(["execFile", "execFileSync"]);
function checkTestWasmBuilds(ws, file, program) {
  const bindings = new Set(execFileMethods);
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || !/^(?:node:)?child_process$/.test(node.source.value)) continue;
    for (const specifier of node.specifiers) {
      if (execFileMethods.has(specifier.imported?.name ?? specifier.imported?.value)) bindings.add(specifier.local.name);
    }
  }
  for (const node of nodes(program)) {
    if (node.type !== "CallExpression" || stringValue(unwrap(node.arguments[0])) !== "blood") continue;
    const callee = unwrap(node.callee);
    if (!bindings.has(callee.name) && !(callee.type === "MemberExpression" && execFileMethods.has(propertyName(callee)))) continue;
    const args = unwrap(node.arguments[1]);
    if (args?.type === "ArrayExpression" && args.elements.every((element, i) => {
      const flag = stringValue(unwrap(element));
      if (flag === "--target") {
        const target = stringValue(unwrap(args.elements[i + 1]));
        return target !== undefined && !/^wasm/.test(target);
      }
      return element?.type !== "SpreadElement" && !/^--target=wasm/.test(flag ?? "");
    })) continue;
    ws.report(file, node.start, "wasm-test-build", "Tests must not compile Wasm with blood",
      "Build the workspace first and load the packaged Wasm; use inline arguments for native-only Blood commands.");
  }
}

function uriTest(expr, path) {
  const test = unwrap(expr);
  if (test.type === "LogicalExpression" && test.operator === "||") return uriTest(test.left, path) || uriTest(test.right, path);
  return test.type === "CallExpression" && test.callee.object?.name === path &&
    propertyName(test.callee) === "startsWith" && stringValue(test.arguments[0]) === "file:";
}

function rejects(branch) {
  const statement = branch.type === "BlockStatement" ? branch.body[0] : branch;
  return statement?.type === "ThrowStatement" || statement?.type === "ReturnStatement" ||
    statement?.type === "ExpressionStatement" && propertyName(statement.expression.callee) === "fail";
}

function checkGuards(file, node, ancestors, report) {
  if (file === "packages/host/src/sqlite.ts" && node.type === "NewExpression" && node.callee.name === "DatabaseSync") {
    const path = node.arguments[0]?.name;
    const body = ancestors.findLast(functionNode)?.body.body ?? [];
    const guarded = path && body.some(statement => statement.end <= node.start && statement.type === "IfStatement" &&
      uriTest(statement.test, path) && rejects(statement.consequent));
    if (!guarded) report(node.start, "sqlite-uri-guard", "DatabaseSync opens a path without refusing file: URIs",
      'Reject path.startsWith("file:") before opening the database.');
  }
  if (node.type !== "CallExpression" || node.callee.object?.name !== "String" || propertyName(node.callee) !== "fromCodePoint") return;
  const scope = ancestors.slice(ancestors.findLastIndex(functionNode) + 1);
  for (const arg of node.arguments) {
    const bounded = (test, operator = "<=") => {
      const value = unwrap(test);
      if (value?.type === "LogicalExpression") return bounded(value.left, operator) || bounded(value.right, operator);
      return value?.type === "BinaryExpression" && value.end <= node.start && arg.name && value.left.name === arg.name &&
        value.operator === operator && value.right.value === 0x10ffff;
    };
    const guarded = scope.some(parent =>
      parent.type === "LogicalExpression" && parent.operator === "&&" && bounded(parent.left) ||
      parent.type === "IfStatement" && parent.consequent.start <= node.start && node.end <= parent.consequent.end && bounded(parent.test) ||
      parent.type === "BlockStatement" && parent.body.some(statement => statement.end <= node.start && (
        statement.type === "IfStatement" && bounded(statement.test, ">") && rejects(statement.consequent) ||
        statement.type === "ExpressionStatement" && statement.expression.type === "CallExpression" &&
          ["check", "requireValue", "syntax", "assert"].includes(statement.expression.callee.name) &&
          bounded(statement.expression.arguments[0]))));
    if (!guarded) report(node.start, "xml-codepoint-guard", "String.fromCodePoint lacks a preceding scalar bound",
      "Check the same value against 0x10ffff in this function before decoding.");
  }
}

function checkCurrencies(ws, programs) {
  const ledger = "packages/ledger/src/interchange.ts";
  const statement = "packages/reconcile/src/statement.ts";
  if (!programs.has(ledger) && !programs.has(statement)) return;
  const report = (file, message) => ws.report(file, 0, "iso4217-currency-parity", message,
    "Keep ISO 4217 minor units consistent across ledger and reconcile, including UYI at zero.");
  function scales(file) {
    const loop = programs.get(file)?.body.find(item => item.type === "ForOfStatement" &&
      item.left.declarations?.[0]?.id.elements?.[1]?.name === "codes");
    const map = new Map();
    for (const row of unwrap(loop?.right)?.elements ?? []) {
      const [exponent, codes] = row?.elements ?? [];
      const text = stringValue(codes);
      if (!Number.isInteger(exponent?.value) || !text) {
        report(file, "Cannot read currency exponents");
        continue;
      }
      for (const code of text.split(" ")) {
        if (!/^[A-Z]{3}$/.test(code) || map.has(code)) report(file, `Invalid or duplicate currency: ${code}`);
        map.set(code, exponent.value);
      }
    }
    if (map.get("UYI") !== 0) report(file, "Missing UYI: 0 in the exponent table");
    return map;
  }
  const fallback = [...nodes(programs.get(ledger))].find(node => node.type === "LogicalExpression" && node.operator === "??" &&
    node.left.callee?.object?.name === "exponents" && propertyName(node.left.callee) === "get")?.right.value;
  if (fallback !== 2) report(ledger, "Expected a two-digit default for ledger currencies");
  const exceptions = scales(ledger);
  const supported = scales(statement);
  for (const [code, exponent] of supported) {
    const digits = exceptions.get(code) ?? fallback;
    if (digits !== exponent) report(statement, `${code}: ledger uses ${digits}, reconcile uses ${exponent}`);
  }
}

function sourceFiles(ws, pkg) {
  const files = Array.isArray(pkg.data.files) ? pkg.data.files.filter(file => typeof file === "string") : [];
  return ws.files(pkg.path, file => {
    if (!scriptFile(file)) return false;
    const local = file.slice(pkg.path.length + 1);
    if (/^src\//.test(local)) return true;
    if (!/\.[cm]?jsx?$/.test(local)) return false;
    return files.some(pattern => {
      const path = pattern.replace(/^\.\//, "").replace(/\/$/, "");
      return matchesGlob(local, path) || local.startsWith(`${path}/`);
    });
  });
}

function checkOrphans(ws, pkg, scripts, rootScripts) {
  const referenced = new Set();
  const commands = Object.values(pkg.data.scripts ?? {}).join("\n");
  function visit(file) {
    if (referenced.has(file) || !scripts.has(file)) return;
    referenced.add(file);
    for (const child of scripts.get(file)) visit(child);
  }
  for (const file of scripts.keys()) {
    const local = file.slice(pkg.path.length + 1);
    if (commands.includes(local) || rootScripts.includes(file)) visit(file);
  }
  for (const file of scripts.keys()) {
    if (!referenced.has(file)) ws.report(file, 0, "pkg-orphan-scripts", "Package script is not referenced",
      "Wire this script into package.json scripts or remove it.");
  }
}

export function checkScripts(ws, packages, rootScripts = "") {
  const paths = [];
  const currencies = new Map();
  const checkDurableKits = durableKitCheck(ws);
  const rpc = rpcClassCheck(ws);
  for (const pkg of packages.values()) {
    if (!pkg.path.startsWith("packages/")) continue;
    if (pkg.data.kind === "composed" && Array.isArray(pkg.data.composes)) {
      const manifest = `blood/mayotray_${pkg.dir}/package.blood`;
      const production = /\bdeps\s*:\s*\[([\s\S]*?)\]/.exec((ws.read(manifest) ?? "").replace(/\/\/[^\n]*/g, ""))?.[1] ?? "";
      const deps = new Set([...production.matchAll(/\bDep\s*\{\s*name\s*:\s*"([^"]+)"/g)].map(m => m[1]));
      for (const id of pkg.data.composes) {
        if (typeof id === "string" && !deps.has(id) && !pkg.data.dependencies?.[id.replace(/^mayotray\./, "@mayotray/")]) {
          ws.report(pkg.file, 0, "sdk-composition", `Composed SDK does not depend on ${id}`,
            `Declare the primitive in ${manifest} or as a runtime SDK dependency.`);
        }
      }
    }
    const exemptions = new Set();
    const browserEntries = new Set();
    for (const [key, entry] of Object.entries(pkg.data.exports ?? {})) {
      const targets = nodeOnly(key) ? exemptions : browserEntries;
      for (const { target } of exportLeaves(entry)) {
        if (typeof target === "string" && scriptFile(target) && !/\.d\.[cm]?ts$/.test(target)) {
          targets.add(runtimeModule(posix.join(pkg.path, target.replace(/^\.\/dist\//, "./src/"))));
        }
      }
    }
    for (const entry of Object.values(pkg.data.imports ?? {})) {
      if (typeof entry?.node !== "string" || typeof entry.default !== "string") continue;
      for (const [targets, target] of [[exemptions, entry.node], [browserEntries, entry.default]]) {
        targets.add(runtimeModule(posix.join(pkg.path, target.replace(/^\.\/dist\//, "./src/"))));
      }
    }
    const isNodeEntry = file => {
      const name = runtimeModule(file);
      return [...exemptions].some(path => wildcardMatch(path, name)) &&
        ![...browserEntries].some(path => wildcardMatch(path, name));
    };

    const scripts = new Map();
    for (const dir of ["src", "scripts", "test"]) {
      for (const file of dir === "src" ? sourceFiles(ws, pkg) : ws.files(`${pkg.path}/${dir}`, scriptFile)) {
        const code = ws.read(file);
        const ast = parseSource(ws, file, code);
        if (!ast) continue;
        const { program, comments } = ast;
        if (dir === "scripts" && /^packages\/[^/]+\/scripts\/[^/]+\.mjs$/.test(file)) scripts.set(file, []);
        if (file === "packages/ledger/src/interchange.ts" || file === "packages/reconcile/src/statement.ts") currencies.set(file, program);
        paths.push(file);
        const browser = dir === "src" && pkg.data.private !== true && !browserExceptions.has(pkg.dir) &&
          !isNodeEntry(file);
        const neutral = dir === "src" && !["cloudflare", "stress-tear"].includes(pkg.dir);
        const library = dir === "src" && pkg.dir !== "cli";
        const identifiers = new Set();
        const report = (start, rule, message, fix) => ws.report(file, start, rule, message, fix);

        const reference = (specifier, start) => checkReference(ws, packages, file, specifier, start, pkg,
          browser ? isNodeEntry : undefined, dir !== "scripts");

        for (const comment of comments) {
          checkSuppression(ws, file, comment);
          checkReferenceComment(comment, reference);
        }
        if (dir === "scripts") checkWasmBuilder(ws, file, program);
        if (dir === "test") checkTestWasmBuilds(ws, file, program);
        if (dir === "src") {
          checkDurableKits(file, program);
          if (pkg.dir === "host") checkAuthorize(ws, file, program);
        }
        const ancestors = [];
        for (const node of nodes(program, dir === "src" ? ancestors : undefined)) {
          rpc.visit(file, node);
          checkModuleReference(node, reference);
          if (scripts.has(file)) {
            const target = stringValue(moduleSource(node));
            if (target) scripts.get(file).push(relativeTarget(ws, file, target));
          }
          if (dir === "src") {
            checkSdkSource(ws, packages, file, node);
            checkGuards(file, node, ancestors, report);
          }
          if (browser && node.type === "ImportExpression" && stringValue(node.source) === undefined) {
            report(node.start, "js-browser-dynamic", "Browser source uses a dynamic import that cannot be checked statically",
              "Use literal specifiers, one per supported module.");
          }
          if (neutral) {
            const token = node.type === "Identifier" ? node.name : stringValue(node);
            if (token !== undefined && hostReference(token)) {
              report(node.start, "host-neutral", `Core source references host or consumer term ${JSON.stringify(token)}`, hostFix);
            }
          }
          checkDebugger(ws, file, node);
          if (library && node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
              (node.callee.object.name === "console" || globalObjects.has(node.callee.object.object?.name) &&
                propertyName(node.callee.object) === "console") && propertyName(node.callee) === "log") {
            report(node.start, "js-console-log", "Library code calls console.log", "Remove the log or let the host own logging.");
          }
          if (!browser) continue;
          if (moduleUrl(node) && unguardedInitializer(node, ancestors)) {
            report(node.start, "js-browser-import-meta-url", "Module initialization constructs a URL from import.meta.url without handling an invalid base",
              "Catch URL construction failure and return undefined, defer resolution until use, or move this code behind a /node export.");
          }
          if (node.type === "Identifier" && globals.includes(node.name)) identifiers.add(node.name);
          if (node.type === "MemberExpression" && globalObjects.has(node.object.name) && globals.includes(propertyName(node))) {
            report(node.start, "js-browser-node", `Browser source references ${node.object.name}.${propertyName(node)}`, nodeFix);
          }
          const pattern = node.type === "VariableDeclarator" && globalObjects.has(node.init?.name) ? node.id :
            node.type === "AssignmentExpression" && globalObjects.has(node.right.name) ? node.left : undefined;
          for (const property of pattern?.properties ?? []) {
            const name = propertyName(property);
            if (globals.includes(name)) report(property.start, "js-browser-node", `Browser source destructures the Node global ${name}`, nodeFix);
          }
        }
        if (browser) checkAmbient(ws, file, code, identifiers);
      }
    }
    checkOrphans(ws, pkg, scripts, rootScripts);
  }
  checkCurrencies(ws, currencies);
  for (const dir of ["blood", "scripts", "examples"]) {
    for (const file of ws.files(dir, scriptFile)) {
      const ast = parseSource(ws, file, ws.read(file));
      if (!ast) continue;
      paths.push(file);
      const owner = dir === "examples" ? [...packages.values()].find(pkg => file.startsWith(`${pkg.path}/`)) : undefined;
      const reference = (specifier, start) => checkReference(ws, packages, file, specifier, start, owner);
      for (const comment of ast.comments) {
        checkSuppression(ws, file, comment);
        checkReferenceComment(comment, reference);
      }
      for (const node of nodes(ast.program)) {
        rpc.visit(file, node);
        checkDebugger(ws, file, node);
        checkModuleReference(node, reference);
      }
    }
  }
  rpc.check();
  return paths;
}

const blank = value => value.replace(/[^\r\n]/g, " ");
const lexical = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\br(#*)"[\s\S]*?"\1|"""[\s\S]*?"""|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\r\n])'/g;
const forbiddenBlood = "time|tls|http[./]tls|jwt|bls|kzg|merkle|secp256k1|bsqlite|sql|pg";
const bloodDependency = new RegExp(`^(?:pkg[./])?(?:${forbiddenBlood})(?:[./]|$)`);
const bloodModule = new RegExp(
  `\\b(?:pkg\\s*[./]\\s*(?:${forbiddenBlood})\\b|std\\s*\\.\\s*(?:crypto\\b|hash\\s*\\.\\s*blake3\\w*)|` +
  `(?:http\\s*\\.\\s*tls\\b|(?:tls|jwt|bls|kzg|merkle|secp256k1)\\s*\\.))`, "gi");
const bloodAmbient = /\bstd\s*\.\s*(?:sys\s*\.\s*(Host|Fs|Net|Clock|Env|Process|Stdio|Random|Scheduler|Db)|perf\s*\.\s*now_ns)\b/g;

function bloodFields(code) {
  const fields = new Map();
  const start = /\bPackage\s*\{/.exec(code);
  if (!start) return fields;
  let depth = 1;
  const tokens = /[{}[\]()]|\b([a-z_]\w*)\s*:/gi;
  tokens.lastIndex = start.index + start[0].length;
  for (const match of code.matchAll(tokens)) {
    if ("{[(".includes(match[0])) depth++;
    else if ("}])".includes(match[0])) {
      if (--depth === 0) break;
    } else if (depth === 1) {
      const key = match[1];
      const found = fields.get(key) ?? [];
      found.push({ start: match.index, end: match.index + match[0].length });
      fields.set(key, found);
    }
  }
  return fields;
}

export function checkBlood(ws) {
  const files = ws.files("blood", path => path.endsWith(".blood"), { includeSkipped: true });
  const packages = new Set(ws.dirs("blood").filter(dir => dir.startsWith("mayotray_")));
  for (const file of files) {
    const [, dir, entry] = file.split("/");
    if (entry) packages.add(dir);
  }
  for (const dir of packages) {
    const file = `blood/${dir}/package.blood`;
    if (ws.read(file) === undefined) {
      ws.report(file, 0, "blood-manifest", `${dir} has no package.blood`, "Add the package manifest with a mayotray.* name and explicit caps.");
      if (!dir.startsWith("mayotray_")) {
        ws.report(file, 0, "blood-namespace", `${dir} is not a mayotray_* package directory`, "Move it to the directory corresponding to its mayotray.* package name.");
      }
    }
  }

  for (const file of files) {
    const source = ws.read(file);
    const quoted = [];
    const content = source.replace(lexical, (match, hashes, start) => {
      if (match.startsWith("/")) return blank(match);
      if (hashes !== undefined) {
        quoted.push({ text: match.slice(2 + hashes.length, -1 - hashes.length), start, raw: true });
        return blank(match);
      }
      if (match.startsWith('"') && !match.startsWith('"""')) quoted.push({ text: match.slice(1, -1), start });
      return match;
    });
    const code = content.replace(lexical, blank);
    const report = (start, rule, message, fix) => ws.report(file, start, rule, message, fix);
    const dir = file.split("/")[1];
    const manifest = file.endsWith("/package.blood");
    const peer = dir === "mayotray_sheet_peer";
    if (manifest && file === `blood/${dir}/package.blood`) {
      if (!/^\/\/ SPDX-License-Identifier: MIT[ \t]*\r?(?:\n|$)/.test(source)) {
        report(0, "blood-spdx", "Manifest is missing its SPDX MIT header", "Add // SPDX-License-Identifier: MIT as the first line.");
      }
      const fields = bloodFields(code);
      const [nameField, duplicate] = fields.get("name") ?? [];
      const name = nameField && /^\s*"([^"]*)"/.exec(content.slice(nameField.end))?.[1];
      const valid = name && /^mayotray\.[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(name) &&
        `mayotray_${name.slice(9).replaceAll(".", "_")}` === dir;
      if (!valid || duplicate) report(duplicate?.start ?? nameField?.start, "blood-namespace",
        duplicate ? "Package declares more than one name" : `${JSON.stringify(name ?? "")} does not match ${dir}`,
        `Declare one exact mayotray.* package name corresponding to blood/${dir}.`);
      const license = /\blicense\s*:/.exec(code);
      if (license) report(license.index, "blood-license-field", "Blood 0.0.29 does not support license fields",
        "Remove license: and keep the SPDX header.");
      const [capField, extraCaps] = fields.get("caps") ?? [];
      const caps = capField && /^\s*\[([^\]]*)\]/.exec(code.slice(capField.end));
      if (!caps || extraCaps || caps[1].replace(/\s/g, "") !== (peer ? ".Stdio" : "") ||
          peer && !/\bentry\s*:\s*"mayotray\.sheet_peer\.main"/.test(content)) {
        report(extraCaps?.start ?? capField?.start, "blood-caps", peer ? "The native Sheet peer must declare only .Stdio and its main entry" :
          "Core and Wasm packages must declare an explicit empty capability list",
        peer ? 'Set caps: [.Stdio] and entry: "mayotray.sheet_peer.main".' : "Set caps: [] and pass host inputs through the request.");
      }
    }
    for (const match of code.matchAll(bloodModule)) {
      report(match.index, "blood-forbidden-module", `Forbidden Blood reference ${match[0]}`,
        "Move the operation to the trusted host or use a pure, approved Blood utility.");
    }
    if (!manifest && !/_tests?\.blood$/.test(file)) {
      if (dir === "mayotray_video" || dir === "mayotray_video_wasm") {
        for (const match of code.matchAll(/\bf(?:32|64)\b/g)) {
          report(match.index, "blood-video-time", `Video core uses floating-point type ${match[0]}`,
            "Keep time in integer ticks and reduced rational units.");
        }
        for (const { text, start } of quoted) {
          if (/\b(?:ffmpeg|ffprobe)\b|-filter_complex\b/i.test(text)) {
            report(start, "blood-video-renderer", "Video core embeds renderer commands",
              "Emit semantic segments and lower the plan in the host adapter.");
          }
        }
      }
      for (const match of code.matchAll(bloodAmbient)) {
        if (peer && match[1] === "Stdio") continue;
        report(match.index, "blood-ambient", `Production Blood code reaches ambient service ${match[0]}`,
          "Pass host inputs explicitly in the request rather than reading ambient services.");
      }
    }
    for (const match of code.matchAll(/\bmayo\s*\./g)) {
      report(match.index, "blood-namespace", "Legacy mayo.* shorthand", "Use the mayotray.* namespace.");
    }
    for (const { text, start, raw } of quoted) {
      if (text.startsWith("mayo.")) report(start, "blood-namespace", `Legacy ${text} shorthand`, "Use the mayotray.* namespace.");
      if (manifest && /(?:^|\s)--export-memory(?:$|\s|=)/.test(text)) {
        report(start, "blood-export-memory", "Manifest commits --export-memory for all targets",
          "Add --export-memory only in the isolated Wasm build copy.");
      }
      if (/^(?:pkg[./]|std[./])/.test(text) && (bloodDependency.test(text) ||
          /^std[./](?:crypto(?:[./]|$)|hash[./]blake3)/i.test(text)) ||
          manifest && bloodDependency.test(text) && /\bname\s*:\s*$/.test(code.slice(Math.max(0, start - 40), start))) {
        report(start, "blood-forbidden-module", `Forbidden Blood dependency ${text}`,
          "Remove the dependency; use trusted host services or pure, approved Blood utilities.");
      }
      if (hostReference(text)) report(start, "host-neutral", `Blood string references a host or consumer: ${JSON.stringify(text)}`, hostFix);
      if (raw) continue;
      for (const interpolation of text.matchAll(/\$\{([^}]+)\}/g)) {
        for (const match of interpolation[1].matchAll(bloodModule)) {
          report(start + 3 + interpolation.index + match.index, "blood-forbidden-module",
            `Forbidden Blood reference ${match[0]}`, "Move the operation to the trusted host or use a pure, approved Blood utility.");
        }
      }
    }
    for (const match of code.matchAll(/\b[a-z_][a-z0-9_]*/gi)) {
      if (hostReference(match[0])) report(match.index, "host-neutral", `Blood source references host or consumer term ${match[0]}`, hostFix);
    }
  }
}
