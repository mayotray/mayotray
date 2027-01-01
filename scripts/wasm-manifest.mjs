import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const repository = "https://github.com/mayotray/mayotray";
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const catalog = {
  allocations: ["allocations"],
  brain: ["mayotray_brain"],
  palette: ["mayotray_palette"],
  timetravel: ["mayotray_timetravel"],
  history: ["mayotray_history"],
  calendar: ["calendar"],
  cloudflare: ["sheet_xlsx"],
  commitments: ["commitments"],
  config: ["mayotray_config"],
  diagram: ["diagram"],
  doc: ["mayotray_doc", "mayotray_doc_docx"],
  emulate: ["mayotray_emulate"],
  facts: ["facts"],
  graph: ["graph"],
  inventory: ["inventory"],
  ledger: ["ledger"],
  link: ["link"],
  markdown: ["markdown"],
  pdf: ["mayotray_pdf"],
  pipeline: ["mayotray_pipeline"],
  plan: ["plan"],
  policy: ["mayotray_policy"],
  queue: ["queue"],
  rates: ["rates"],
  reconcile: ["reconcile"],
  schedule: ["schedule"],
  search: ["mayotray_search"],
  sheet: ["csv", "sheet_xlsx", "tier0_calc", "tier1_table", "tier2_finance", "tier3_full"],
  slides: ["mayotray_slides", "mayotray_slides_pptx"],
  sql: ["mayotray_sql"],
  table: ["csv", "table"],
  timesheets: ["timesheets"],
  todos: ["todos"],
  video: ["video"],
  workflow: ["workflow"],
};
export const expectedPaths = Object.entries(catalog).flatMap(([pkg, stems]) =>
  stems.map(stem => `packages/${pkg}/dist/wasm/${stem}.wasm`));
export const toolchain = {
  blood: "0.0.29",
  bloodCommit: "0a10e4f8",
  lld: "18.1.3",
  node: "24.22.3",
  pnpm: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).packageManager.slice("pnpm@".length),
  flags: "--target wasm32-unknown-unknown --emit cdylib --release --opt z",
};

const digestOf = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const assetName = ({ id, version }) => `${id}-${version}.wasm`;
function entries(dir) {
  try {
    return readdirSync(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function verifyWasmIdentity(artifact, bytes) {
  assert.equal(bytes.byteLength, artifact.size, `${artifact.id}: Wasm size mismatch`);
  assert.equal(digestOf(bytes), artifact.digest, `${artifact.id}: Wasm digest mismatch`);
}

export function buildManifest({ commit, baseUrl, release = false, allowPartial = false } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const head = !release || commit === undefined ? git("rev-parse", "HEAD") : undefined;
  commit ??= head;
  assert(/^[0-9a-f]{40}$/.test(commit), "--commit must be a full 40-character lowercase git SHA");
  const tags = new Set(!release && commit === head ? git("tag", "--points-at", "HEAD").split("\n") : []);
  let base;
  if (baseUrl !== undefined) {
    const url = new URL(baseUrl);
    assert(/^https:\/\//i.test(baseUrl) && url.protocol === "https:" && url.href === url.origin + url.pathname,
      "--base-url must be an HTTPS directory URL without credentials, a query or a fragment");
    base = url.href.replace(/\/+$/, "") + "/";
  }

  const artifacts = [];
  const ids = new Set();
  for (const dir of entries("packages").filter(entry => entry.isDirectory())) {
    const path = `packages/${dir.name}`;
    const filenames = entries(`${path}/dist/wasm`).filter(entry => entry.isFile() && entry.name.endsWith(".wasm"));
    if (!filenames.length) continue;
    const pkg = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
    const slug = /^@mayotray\/([a-z0-9-]+)$/.exec(pkg.name)?.[1];
    if (pkg.private || !slug) continue;
    const { version: packageVersion, description, license } = pkg;
    assert(typeof packageVersion === "string" && semver.test(packageVersion), `${path}: expected an exact semver`);
    const [baseVersion] = packageVersion.split("+", 1);
    const version = release || tags.has(`v${packageVersion}`) ? packageVersion : `${baseVersion}-dev.g${commit.slice(0, 7)}`;
    assert(semver.test(version), `${path}: emitted version ${version} is not valid SemVer`);
    assert(typeof description === "string" && description.trim(), `${path}: missing package description`);
    assert.equal(license, "MIT", `${path}: expected an MIT license`);

    for (const { name: filename } of filenames) {
      const stem = filename.slice(0, -".wasm".length);
      assert(/^[a-z0-9][a-z0-9_-]*$/.test(stem), `${path}: unsupported artifact name ${filename}`);
      const slugged = stem.replace(/^mayotray_/, "").replaceAll("_", "-");
      const id = `mayotray-${slugged === slug || slugged.startsWith(`${slug}-`) ? slugged : `${slug}-${slugged}`}`;
      assert(!ids.has(id), `Duplicate Wasm artifact id: ${id} (${path}/${filename})`);
      ids.add(id);
      const artifactPath = `${path}/dist/wasm/${filename}`;
      const bytes = readFileSync(join(root, artifactPath));
      const module = new WebAssembly.Module(bytes);
      const wasmImports = WebAssembly.Module.imports(module).length;
      assert.equal(wasmImports, 0, `${artifactPath}: expected zero Wasm imports`);
      const wasmExports = WebAssembly.Module.exports(module).map(({ name }) => name).sort();
      const asset = encodeURIComponent(assetName({ id, version }));
      artifacts.push({
        id,
        name: `mayotray.${slug} (${stem})`,
        description,
        version,
        media_type: "application/wasm",
        digest: digestOf(bytes),
        size: bytes.byteLength,
        urls: [`${base ?? `${repository}/releases/download/v${encodeURIComponent(version)}/`}${asset}`],
        license,
        source: { repository, commit, path },
        capabilities: [],
        optional: false,
        mayotray: {
          package: pkg.name, artifactPath, wasmImports, wasmExports,
          toolchain: { ...toolchain, command: `pnpm install --frozen-lockfile && pnpm --filter '${pkg.name}...' run build` },
        },
      });
    }
  }
  assert(artifacts.length, "No public Wasm artifacts found; run pnpm build first");
  const found = new Set(artifacts.map(artifact => artifact.mayotray.artifactPath));
  const missing = expectedPaths.filter(path => !found.has(path));
  assert(allowPartial || !missing.length,
    `Missing public Wasm artifacts; run pnpm build or pass --allow-partial for a local subset:\n${missing.join("\n")}`);
  const unlisted = [...found].filter(path => !expectedPaths.includes(path));
  assert(!unlisted.length, `Unlisted public Wasm artifacts; update the catalog or clean the build:\n${unlisted.join("\n")}`);
  artifacts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { artifacts, metadata: { origin: "declared", publication: "unpublished" } };
}

export function stageAssets(manifest, destination) {
  mkdirSync(destination, { recursive: true });
  const notices = new Map([["LICENSE", "LICENSE"], ["NOTICE-runtime", "blood/NOTICE-runtime"]]);
  if (manifest.artifacts.some(({ mayotray }) => ["@mayotray/sheet", "@mayotray/cloudflare"].includes(mayotray.package))) {
    notices.set("NOTICE-sheet", "blood/mayotray_sheet/NOTICE");
    notices.set("NOTICE-sheet-zone-data", "blood/mayotray_sheet/zone-data/NOTICE");
  }
  for (const dir of entries("packages").filter(entry => entry.isDirectory())) {
    const path = `packages/${dir.name}`;
    for (const file of entries(path)) {
      if (!file.isFile() || !file.name.startsWith("NOTICE")) continue;
      const asset = `NOTICE-${dir.name}${file.name.slice("NOTICE".length)}`;
      assert(!notices.has(asset), `Duplicate release notice: ${asset}`);
      notices.set(asset, `${path}/${file.name}`);
    }
  }
  for (const [name, path] of notices) copyFileSync(join(root, path), join(destination, name));
  for (const artifact of manifest.artifacts) {
    const bytes = readFileSync(join(root, artifact.mayotray.artifactPath));
    verifyWasmIdentity(artifact, bytes);
    writeFileSync(join(destination, assetName(artifact)), bytes);
  }
}

function main() {
  const { values } = parseArgs({ options: {
    commit: { type: "string" },
    release: { type: "boolean" },
    "base-url": { type: "string" },
    out: { type: "string" },
    stdout: { type: "boolean" },
    "assets-dir": { type: "string" },
    "allow-partial": { type: "boolean" },
  } });
  const manifest = buildManifest({
    commit: values.commit, baseUrl: values["base-url"], release: values.release, allowPartial: values["allow-partial"],
  });
  const json = JSON.stringify(manifest, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value, 2) + "\n";
  if (values["assets-dir"]) stageAssets(manifest, resolve(values["assets-dir"]));
  if (values.out !== undefined || !values.stdout) {
    const destination = values.out === undefined ? join(root, "dist/wasm-manifest.json") : resolve(values.out);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, json);
  }
  if (values.stdout) process.stdout.write(json);
}

if (import.meta.main) main();
