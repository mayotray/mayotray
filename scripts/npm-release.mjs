import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assertReleaseVersion, bumpRelease, rangeSatisfiesRelease,
} from "./versioning.mjs";
import { expectedPaths, toolchain, verifyWasmIdentity } from "./wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const registry = "https://registry.npmjs.org/";
const repositoryUrl = "https://github.com/mayotray/mayotray";
const dependencyFields = ["dependencies", "optionalDependencies", "peerDependencies"];
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const versionPart = "(?:0|[1-9]\\d*)";
const prereleasePart = `(?:${versionPart}|\\d*[a-zA-Z-][a-zA-Z0-9-]*)`;
const releaseVersion = new RegExp(`^v(${versionPart}\\.${versionPart}\\.${versionPart}(?:-${prereleasePart}(?:\\.${prereleasePart})*)?)$`);

function assertPackage(pkg, dir, version, packed = false) {
  assert(!pkg.private, `${dir}: expected a public package`);
  assert.equal(pkg.name, `@mayotray/${dir}`);
  assert.equal(pkg.version, version, `${pkg.name}: package version does not match the tag`);
  assert.equal(pkg.blood, toolchain.blood, `${pkg.name}: blood metadata must be ${toolchain.blood}`);
  const url = packed && pkg.repository?.url === `git+${repositoryUrl}.git` ? pkg.repository.url : repositoryUrl;
  assert.deepEqual(pkg.repository, { type: "git", url, directory: `packages/${dir}` },
    `${pkg.name}: invalid repository metadata`);
  if (!packed) return;
  for (const field of dependencyFields) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (!name.startsWith("@mayotray/")) continue;
      assert(rangeSatisfiesRelease(range, version),
        `${pkg.name}: packed ${field} ${name}@${range} does not resolve ${version}`);
    }
  }
}

function packageOrder(version) {
  const packages = new Map();
  for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const dir = entry.name;
    const path = join(root, "packages", dir, "package.json");
    if (!entry.isDirectory() || !existsSync(path)) continue;
    const pkg = readJson(path);
    if (pkg.private) continue;
    assert(/^[a-z0-9-]+$/.test(dir), `${dir}: invalid package directory`);
    assertPackage(pkg, dir, version);
    packages.set(pkg.name, { dir, name: pkg.name, deps: new Set(dependencyFields.flatMap(field => Object.keys(pkg[field] ?? {}))) });
  }

  const order = [];
  const done = new Set();
  const pending = new Set();
  const visit = name => {
    if (done.has(name)) return;
    assert(!pending.has(name), `Cyclic release dependency at ${name}`);
    const pkg = packages.get(name);
    assert(pkg, `Missing public release dependency ${name}`);
    pending.add(name);
    for (const dep of pkg.deps) {
      if (dep.startsWith("@mayotray/")) visit(dep);
    }
    pending.delete(name);
    done.add(name);
    order.push(pkg);
  };
  for (const dir of ["host", "brain", "link"]) visit(`@mayotray/${dir}`);
  for (const name of packages.keys()) {
    if (name !== "@mayotray/cli") visit(name);
  }
  visit("@mayotray/cli");
  assert.deepEqual(order.slice(0, 3).map(pkg => pkg.dir), ["host", "brain", "link"], "Invalid release foundation order");
  assert.equal(order.at(-1).dir, "cli", "A public package cannot depend on the CLI");
  return order;
}

function verifyWasm(version, referencePath) {
  const { artifacts } = readJson(join(root, "dist/wasm-manifest.json"));
  assert.equal(artifacts.length, expectedPaths.length, "Incomplete rebuilt Wasm catalog");
  assert.deepEqual(artifacts.map(a => a.mayotray.artifactPath).sort(), [...expectedPaths].sort(),
    "Rebuilt manifest paths do not match the Wasm catalog");
  const reference = referencePath ? readJson(referencePath).artifacts : undefined;
  const byId = new Map(reference?.map(a => [a.id, a]));
  if (referencePath) {
    assert.equal(reference?.length, artifacts.length, "GitHub Release Wasm count differs from the rebuilt catalog");
    assert.equal(byId.size, artifacts.length, "Duplicate Wasm IDs in GitHub Release manifest");
  }
  for (const artifact of artifacts) {
    assert.equal(artifact.version, version, `${artifact.id}: Wasm version does not match the tag`);
    const bytes = readFileSync(join(root, artifact.mayotray.artifactPath));
    verifyWasmIdentity(artifact, bytes);
    if (!referencePath) continue;
    const released = byId.get(artifact.id);
    assert(released, `${artifact.id}: missing from GitHub Release manifest`);
    assert.equal(released.version, artifact.version, `${artifact.id}: GitHub Release version mismatch`);
    assert.deepEqual(released.source, artifact.source, `${artifact.id}: GitHub Release source mismatch`);
    assert.equal(released.mayotray.artifactPath, artifact.mayotray.artifactPath, `${artifact.id}: GitHub Release path mismatch`);
    verifyWasmIdentity(released, bytes);
  }
  console.log(`Verified all ${artifacts.length} Wasm artifacts${referencePath ? " against the GitHub Release manifest" : ""}.`);
  return artifacts;
}

async function isLive(name, version) {
  const response = await fetch(`${registry}${encodeURIComponent(name)}/${encodeURIComponent(version)}`, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  assert(response.ok, `${name}@${version}: npm registry lookup returned HTTP ${response.status}`);
  const published = await response.json();
  assert(published.name === name && published.version === version, `${name}@${version}: unexpected npm registry metadata`);
  return true;
}

export function npmPublishArgs(tarball, mode) {
  const args = mode === "stage" ? ["stage", "publish"] : ["publish"];
  args.push(tarball, "--access", "public", "--registry", registry, "--ignore-scripts", "--userconfig", "/dev/null",
    "--tag", "latest");
  if (mode === "dry-run") args.push("--dry-run");
  return args;
}

async function main([mode, tag, destination, referencePath]) {
  if (mode === "check-npm") {
    const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(tag ?? "");
    assert(version && (Number(version[1]) > 11 || (Number(version[1]) === 11 && Number(version[2]) >= 15)),
      `npm >= 11.15.0 is required; got ${tag}`);
    return;
  }
  if (mode === "bump") {
    const dryRun = tag === "--dry-run" || process.argv.includes("--dry-run");
    const result = bumpRelease({ dryRun });
    console.log(`${dryRun ? "Would bump" : "Bumped"} ${result.current} -> ${result.version} (Blood ${result.blood})`);
    console.log(`Previous tag: ${result.previous ?? "(none)"}`);
    console.log(`Changed packages: ${result.changed.map(dir => `@mayotray/${dir}`).join(", ") || "(none)"}`);
    console.log(result.files.join("\n"));
    return;
  }
  assert(["pack", "dry-run", "stage", "publish"].includes(mode), `Unknown npm release mode: ${mode}`);
  const version = releaseVersion.exec(tag ?? "")?.[1];
  assert(version && destination, "Expected a v-prefixed release version and a tarball directory");
  assertReleaseVersion(version, toolchain.blood);
  const order = packageOrder(version);
  const out = resolve(destination);
  const artifacts = mode === "pack" ? verifyWasm(version, referencePath) : [];
  if (mode === "pack") mkdirSync(out);

  for (const { name, dir } of order) {
    if (await isLive(name, version)) {
      console.log(`Skip ${name}@${version} (already live on npm).`);
      continue;
    }
    const tarball = join(out, `${dir}-${version}.tgz`);
    console.log(`${mode}: ${name}@${version}`);
    if (mode === "pack") {
      const packageDir = join(root, "packages", dir);
      execFileSync("pnpm", ["pack", "--out", tarball, "--silent"], { cwd: packageDir, stdio: "inherit" });
      const unpack = (file, maxBuffer) => execFileSync("tar", ["-xOzf", tarball, `package/${file}`], { maxBuffer });
      const manifest = unpack("package.json").toString("utf8");
      assert(!manifest.includes("workspace:"), `${name}: workspace protocol leaked into the packed manifest`);
      assertPackage(JSON.parse(manifest), dir, version, true);
      for (const artifact of artifacts.filter(a => a.mayotray.package === name)) {
        const file = artifact.mayotray.artifactPath.slice(`packages/${dir}/`.length);
        verifyWasmIdentity(artifact, unpack(file, artifact.size + 1));
      }
    } else {
      assert(existsSync(tarball), `${name}: no verified tarball for the unpublished version; rebuild the pack job`);
      const args = npmPublishArgs(tarball, mode);
      const env = { ...process.env };
      if (mode === "dry-run") {
        delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
        delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
        delete env.NPM_ID_TOKEN;
      }
      execFileSync("npm", args, { cwd: out, env, stdio: "inherit" });
    }
  }
}

if (import.meta.main) await main(process.argv.slice(2));
