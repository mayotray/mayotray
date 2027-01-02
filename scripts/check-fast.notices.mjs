import { matchesGlob, posix } from "node:path";
import { parseAst } from "rolldown/parseAst";
import { nodes, propertyName } from "./check-fast.source.mjs";
import { bloodClosure, runtimeNotice, sheetNotice, zoneNotice, zoneNotices } from "./wasm-notices.mjs";

function builtPackages(ws, pkg, packages, artifact) {
  const ids = new Set();
  const commands = new Set();
  function inspect(command) {
    if (commands.has(command)) return;
    commands.add(command);
    for (const [, script] of command?.matchAll(/\bpnpm\s+run\s+([\w:-]+)/g) ?? []) inspect(pkg.data.scripts[script]);
    for (const [, script] of command?.matchAll(/\bnode\s+([\w./-]+\.mjs)(?=\s|$)/g) ?? []) {
      const file = posix.join(pkg.path, script);
      const source = ws.read(file);
      if (source === undefined) continue;
      let ast;
      try {
        ast = parseAst(source, {}, file);
      } catch {
        continue;
      }
      for (const node of nodes(ast)) {
        if (node.type !== "CallExpression") continue;
        if (node.callee.name === "buildWasm") {
          const outputs = node.arguments[0]?.properties?.find(prop => propertyName(prop) === "artifacts")?.value.properties;
          for (const output of outputs ?? []) {
            if (!artifact || propertyName(output) === artifact) ids.add(output.value.value);
          }
        } else if (!artifact && node.callee.name === "compile") {
          ids.add(node.arguments[0]?.value);
        } else if (!artifact && node.callee.object?.type === "MetaProperty" && propertyName(node.callee) === "resolve") {
          const target = /^(@mayotray\/[^/]+)\/wasm\/([^/]+\.wasm)$/.exec(node.arguments[0]?.value);
          const producer = target && packages.get(target[1]);
          if (producer) for (const id of builtPackages(ws, producer, packages, target[2])) ids.add(id);
        }
      }
    }
  }
  inspect(pkg.data.scripts?.build);
  return [...ids].filter(id => typeof id === "string");
}

export function checkWasmNotices(ws, pkg, packages) {
  const { dir, path, data, report } = pkg;
  const files = Array.isArray(data.files) ? data.files.filter(file => typeof file === "string") : [];
  const packs = name => {
    const parts = name.split("/");
    return files.reduce((included, entry) => {
      const pattern = entry.replace(/^!?(?:\.\/)?/, "").replace(/\/$/, "");
      return parts.some((_, i) => matchesGlob(parts.slice(0, i + 1).join("/"), pattern)) ?
        !entry.startsWith("!") : included;
    }, false);
  };
  function requireNotice(source, packed = posix.basename(source)) {
    if (!ws.read(source)?.trim() || !packs(packed)) report(["files"], "wasm-notice-complete",
      `Missing or unpublished ${source} (packaged as ${packed})`, `Ship the non-empty notice at ${packed}.`);
  }
  for (const entry of files.map(file => file.replace(/^\.\//, ""))) {
    if (/^NOTICE[\w.-]*$/.test(entry) && !ws.read(`${path}/${entry}`)?.trim()) {
      report(["files"], "wasm-notice-complete", `${entry} is listed but absent at the package root`,
        "List only real root notices and include generated notices through their output paths.");
    }
  }
  const creditsPath = `${path}/${dir === "sheet" ? "NOTICE-blood" : "NOTICE"}`;
  requireNotice(creditsPath);
  if (dir === "sheet") requireNotice(sheetNotice, "dist/wasm/NOTICE");
  const ids = builtPackages(ws, pkg, packages);
  if (!ids.length) {
    if (data.scripts?.build) report(["scripts", "build"], "wasm-notice-deps", "Cannot trace the shipped Wasm to a Blood build",
      "Declare literal Blood package IDs in the Wasm builder or point to the exported Wasm it stages.");
    return;
  }
  requireNotice(runtimeNotice, "dist/wasm/NOTICE-runtime");
  const { local, upstream } = bloodClosure(ids, file => {
    const text = ws.read(file);
    if (text === undefined) ws.report(file, 0, "wasm-notice-deps", "Missing manifest for a shipped Blood dependency",
      "Use the package's actual Blood manifest to resolve its production dependencies.");
    return text ?? "";
  });
  const lock = new Map([...((ws.read("package.lock") ?? "").matchAll(/\bLockedDep\s*\{([^}]+)\}/g))].map(([, fields]) => [
    /\bname\s*:\s*"([^"]+)"/.exec(fields)?.[1], fields,
  ]));
  const credited = new Set((ws.read(creditsPath) ?? "").match(/\bpkg\/[\w/-]+/g) ?? []);
  const visited = new Set();
  const expected = new Set();
  function visit(name) {
    if (visited.has(name)) return;
    visited.add(name);
    const fields = lock.get(name) ?? "";
    const credit = /\bpath\s*:\s*"(pkg\/[^"]+)"/.exec(fields)?.[1];
    if (!credit || /\btest_only\s*:\s*true\b/.test(fields)) {
      ws.report("package.lock", 0, "wasm-notice-deps", `No production pkg/* lock entry for ${name}`,
        "Resolve the upstream runtime dependency in package.lock before attributing it.");
      return;
    }
    expected.add(credit);
    const deps = /\bdeps\s*:\s*\[([^\]]*)\]/.exec(fields)?.[1] ?? "";
    for (const [, dep] of deps.matchAll(/"([^"]+)"/g)) visit(dep);
  }
  upstream.forEach(visit);
  const missing = [...expected].filter(credit => !credited.has(credit)).sort();
  if (missing.length) ws.report(creditsPath, 0, "wasm-notice-deps", `Missing Blood credits: ${missing.join(", ")}`,
    "Credit the upstream packages reached by the production build and lockfile.");
  const zone = zoneNotice(ids, local);
  if (zone) {
    requireNotice(zoneNotices[zone], "dist/wasm/NOTICE-tzdata");
    const version = ws.read(zoneNotices[zone])?.match(/\b20\d{2}[a-z]\b/)?.[0];
    if (dir !== "sheet" && version &&
        ![version, "dist/wasm/NOTICE-tzdata", zone].every(value => ws.read(creditsPath)?.includes(value))) {
      ws.report(creditsPath, 0, "wasm-notice-deps", `Missing IANA tzdata ${version} attribution`,
        `Reference the packed NOTICE-tzdata and release asset ${zone}.`);
    }
  }
}
