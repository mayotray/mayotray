import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkContracts, readPackages } from "./check-fast.contracts.mjs";
import { checkBlood, checkScripts } from "./check-fast.source.mjs";

export const workspaceRoot = resolve(import.meta.dirname, "..");
const oxlint = fileURLToPath(new URL("./bin/oxlint", import.meta.resolve("oxlint/package.json")));
const correctness = {
  "no-unused-vars": "Remove the unused binding or prefix an intentionally unused binding with _.",
  "no-unreachable": "Remove the dead statement or move it before the terminating statement.",
  "no-dupe-keys": "Remove or rename the duplicate object key.",
  "no-self-compare": "Compare against the intended second value.",
  "no-compare-neg-zero": "Use Object.is(value, -0) to distinguish negative zero.",
  "use-isnan": "Use Number.isNaN(value) instead of comparing with NaN.",
  "valid-typeof": "Compare typeof with a valid typeof result string.",
  "no-async-promise-executor": "Use a synchronous executor or return an async function's promise directly.",
};

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const skipped = new Set(["node_modules", "dist", "coverage", "target"]);

export function createWorkspace(root) {
  const diagnostics = [];
  const cache = new Map();
  function entries(path, includeSkipped = false) {
    try {
      return readdirSync(resolve(root, path), { withFileTypes: true })
        .filter(entry => includeSkipped || !entry.name.startsWith(".") && !skipped.has(entry.name))
        .sort((a, b) => compare(a.name, b.name));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  function read(path) {
    if (!cache.has(path)) {
      try {
        cache.set(path, readFileSync(resolve(root, path), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        cache.set(path, undefined);
      }
    }
    return cache.get(path);
  }
  function files(dir, predicate, options) {
    return entries(dir, options?.includeSkipped).flatMap(entry => {
      const path = `${dir}/${entry.name}`;
      return entry.isDirectory() ? files(path, predicate, options) : entry.isFile() && predicate(path) ? [path] : [];
    });
  }
  function report(path, offset, rule, message, fix) {
    const code = offset > 0 ? read(path) : undefined;
    const line = code ? 1 + (code.slice(0, offset).match(/\n/g)?.length ?? 0) : 1;
    diagnostics.push({ path, line, rule, message, fix });
  }
  return {
    root, read, files, report, diagnostics,
    dirs: path => entries(path).filter(entry => entry.isDirectory()).map(entry => entry.name),
  };
}

function checkCorrectness(ws, paths) {
  if (!paths.length) return;
  const result = spawnSync(process.execPath, [oxlint, "--threads=2", "--no-ignore", "--disable-nested-config",
    "-c", fileURLToPath(new URL("./check-fast.oxlint.json", import.meta.url)), "-f", "json", ...paths,
  ], { cwd: ws.root, encoding: "utf8" });
  try {
    const { diagnostics } = JSON.parse(result.stdout);
    if (!Array.isArray(diagnostics) || result.error || result.signal || result.status !== 0 && !diagnostics.length) {
      throw new Error("No Oxlint diagnostics");
    }
    for (const { filename, labels, code, message } of diagnostics) {
      const rule = code?.match(/\(([^)]+)\)/)?.[1];
      ws.diagnostics.push({ path: filename.replaceAll("\\", "/"), line: labels?.[0]?.span.line ?? 1,
        rule: rule ? `js-${rule}` : "js-syntax", message,
        fix: correctness[rule] ?? "Correct the syntax at the reported line." });
    }
  } catch {
    ws.report("package.json", 0, "lint-tool", "Oxlint did not produce a valid result",
      "Run pnpm install --frozen-lockfile and verify the pinned Oxlint binary runs on this platform.");
  }
}

export function checkFast(root = workspaceRoot) {
  const ws = createWorkspace(root);
  const packages = readPackages(ws);
  checkBlood(ws);
  const rootScripts = checkContracts(ws, packages);
  checkCorrectness(ws, checkScripts(ws, packages, rootScripts));
  const uniq = new Map(ws.diagnostics.map(item => [formatDiagnostic(item), item]));
  return [...uniq.values()].sort((a, b) =>
    compare(a.path, b.path) || a.line - b.line || compare(a.rule, b.rule) || compare(a.message, b.message));
}

const oneLine = text => String(text).replace(/\s+/g, " ").trim();
export const formatDiagnostic = ({ path, line, rule, message, fix }) =>
  `${posix.normalize(path)}:${line} [${rule}] ${oneLine(message)} -> Fix: ${oneLine(fix)}`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const diagnostics = checkFast();
    if (diagnostics.length) {
      process.stderr.write(diagnostics.map(formatDiagnostic).join("\n") + "\n");
      process.exitCode = 1;
    } else {
      process.stdout.write("check:fast passed\n");
    }
  } catch (error) {
    const path = error.path?.startsWith(`${workspaceRoot}/`) ? error.path.slice(workspaceRoot.length + 1) : "package.json";
    process.stderr.write(formatDiagnostic({ path, line: 1, rule: "lint-input", message: error.message,
      fix: "Check the reported file or directory and rerun pnpm check:fast." }) + "\n");
    process.exitCode = 1;
  }
}
