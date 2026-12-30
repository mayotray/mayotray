import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { expectedPaths, toolchain, verifyWasmIdentity } from "./wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const { values } = parseArgs({ options: {
  quick: { type: "boolean" },
  all: { type: "boolean" },
  "against-manifest": { type: "string" },
} });
assert(!values.quick || !values.all, "--quick and --all are mutually exclusive");
const manifest = values["against-manifest"] === undefined ? undefined
  : JSON.parse(readFileSync(values["against-manifest"], "utf8"));

function checkVersion(command, pattern, expected) {
  const version = execFileSync(command, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(version.match(pattern)?.[1], expected, `Unexpected ${command} version: ${version}`);
  console.log(version);
}

function build(directory) {
  const output = name => join(directory, name);
  const env = { ...process.env, TMPDIR: directory, BLOOD_DB: output("blood-store") };
  const run = (script, ...args) => execFileSync(process.execPath, [join(root, script), ...args],
    { cwd: directory, env, stdio: "inherit" });
  const runBuilder = (pkg, ...args) => run(`packages/${pkg}/scripts/build-wasm.mjs`, ...args);
  if (values.all) {
    for (const script of globSync("packages/*/scripts/build-*wasm.mjs", { cwd: root }).sort()) {
      const pkg = script.split("/")[1];
      if (!expectedPaths.some(path => path.startsWith(`packages/${pkg}/`))) continue;
      run(script, output(pkg), ...(script === "packages/sheet/scripts/build-wasm.mjs" ? ["--wasm-only"] : []));
    }
    run("scripts/build-csv-wasm.mjs", output("table"));
    const artifacts = globSync("*/*.wasm", { cwd: directory }).sort();
    assert.deepEqual(artifacts.map(path => basename(path)).sort(), [...new Set(expectedPaths.map(path => basename(path)))].sort(),
      "Rebuilt Wasm artifacts do not match the public catalog");
    return artifacts;
  }
  const tiers = values.quick ? ["tier0_calc"] : ["tier0_calc", "tier3_full"];
  runBuilder("sheet", output("sheet"), "--wasm-only", ...tiers.flatMap(tier => ["--tier", tier]));
  if (!values.quick) {
    runBuilder("brain", output("brain"));
    run("scripts/build-csv-wasm.mjs", output("table"));
  }
  runBuilder("ledger", output("ledger"));
  runBuilder("diagram", output("diagram"));
  runBuilder("pdf", output("pdf"));
  runBuilder("sql", output("sql"));
  runBuilder("video", output("video"));
  return [
    ...tiers.map(tier => `sheet/${tier}.wasm`),
    ...(values.quick ? [] : ["brain/mayotray_brain.wasm", "table/csv.wasm"]),
    "ledger/ledger.wasm",
    "diagram/diagram.wasm",
    "pdf/mayotray_pdf.wasm",
    "sql/mayotray_sql.wasm",
    "video/video.wasm",
  ];
}

function sectionAt(bytes, offset) {
  if (offset >= bytes.length) return "end of file";
  if (offset < 8) return "Wasm header";
  let p = 8;
  const u32 = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes[p++];
      value += (byte & 127) * 2 ** shift;
      if ((byte & 128) === 0) return value;
      shift += 7;
    }
  };
  const names = ["custom", "type", "import", "function", "table", "memory", "global",
    "export", "start", "element", "code", "data", "data count", "tag"];
  while (p < bytes.length) {
    const start = p;
    const id = bytes[p++];
    const size = u32();
    const end = p + size;
    if (offset < end) {
      let name = names[id] ?? `section ${id}`;
      if (id === 0) {
        const length = u32();
        name += ` ${JSON.stringify(bytes.toString("utf8", p, p + length))}`;
      }
      return `${name} section [${start}, ${end})`;
    }
    p = end;
  }
}

checkVersion("blood", /^blood (.+)$/,
  `${toolchain.blood} (#de7e0ab5, store vintage #${toolchain.bloodCommit})`);
checkVersion("wasm-ld", /\bLLD (\d+\.\d+\.\d+)(?:\s|$)/, toolchain.lld);
assert.equal(process.versions.node, toolchain.node, "Unexpected Node version");
checkVersion("pnpm", /^(\S+)$/, toolchain.pnpm);
const experiment = mkdtempSync(join(tmpdir(), "mayotray-repro-"));
let matched = false;
try {
  const a = join(experiment, "a");
  const b = join(experiment, "b-much-longer-checkout-directory");
  mkdirSync(a);
  mkdirSync(b);
  console.log(`A: ${a}\nB: ${b}`);
  const artifacts = build(a);
  build(b);
  const mismatches = [];
  for (const artifact of artifacts) {
    const left = readFileSync(join(a, artifact));
    const right = readFileSync(join(b, artifact));
    console.log(`${artifact}\n  A: sha256:${sha256(left)} (${left.length} bytes)\n  B: sha256:${sha256(right)} (${right.length} bytes)`);
    if (!left.equals(right)) {
      let offset = 0;
      while (offset < Math.min(left.length, right.length) && left[offset] === right[offset]) offset++;
      mismatches.push(`${artifact}: first difference at byte ${offset} (0x${offset.toString(16)}); A: ${sectionAt(left, offset)}, B: ${sectionAt(right, offset)}`);
    } else if (manifest) {
      const paths = values.all ? expectedPaths.filter(path => basename(path) === basename(artifact))
        : [`packages/${artifact.replace("/", "/dist/wasm/")}`];
      for (const path of paths) {
        const entry = manifest.artifacts.find(item => item.mayotray.artifactPath === path);
        try {
          assert(entry, `Missing manifest artifact: ${path}`);
          verifyWasmIdentity(entry, left);
          console.log("  Both match the manifest digest and size");
        } catch (error) {
          mismatches.push(error.message);
        }
      }
    }
  }
  if (mismatches.length) throw new Error(mismatches.join("\n"));
  matched = true;
  console.log(`Byte-identical across both directories: ${artifacts.length} artifacts`);
} finally {
  if (matched) rmSync(experiment, { recursive: true, force: true });
  else console.error(`Reproducibility experiment files retained at ${experiment}`);
}
