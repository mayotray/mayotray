import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyWasmIdentity } from "../../../scripts/wasm-manifest.mjs";

const root = resolve(import.meta.dirname, "../../..");
const script = join(root, "scripts/wasm-manifest.mjs");
const repository = "https://github.com/mayotray/mayotray";
const strictSemver = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const devVersion = (version, commit) => `${version.split("+")[0]}-dev.g${commit.slice(0, 7)}`;
const read = path => readFileSync(join(root, path));
const packageOf = path => JSON.parse(read(`${path}/package.json`));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const releaseUrl = (id, version) =>
  `${repository}/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(`${id}-${version}.wasm`)}`;
const entrypoints = {
  tier0_calc: "mayotray_sheet_run",
  tier1_table: "mayotray_sheet_run",
  tier2_finance: "mayotray_sheet_run",
  tier3_full: "mayotray_sheet_run",
  link: "mayotray_link_run",
  sheet_xlsx: "mayotray_sheet_xlsx_run",
};

describe("mayotray Wasm artifact manifest", () => {
  let directory;
  let gitDir;
  let head;
  let manifest;
  let json;
  const run = (...args) => execFileSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, GIT_DIR: gitDir },
  });

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "mayotray-wasm-manifest-test-"));
    gitDir = join(directory, "fixture.git");
    head = git("rev-parse", "HEAD").trim();
    git("init", "--quiet", "--bare", gitDir);
    execFileSync("git", ["--git-dir", gitDir, "hash-object", "-w", "-t", "commit", "--stdin"], {
      input: execFileSync("git", ["cat-file", "commit", head], { cwd: root }),
    });
    git("--git-dir", gitDir, "update-ref", "HEAD", head);
    const out = join(directory, "nested/manifest.json");
    json = run("--out", out, "--stdout", "--assets-dir", join(directory, "assets"));
    expect(readFileSync(out, "utf8")).toBe(json);
    manifest = JSON.parse(json);
  });

  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("discovers every built public artifact with stable IDs and bytes", () => {
    const ids = manifest.artifacts.map(({ id }) => id);
    expect(ids).toEqual([...new Set(ids)].sort());
    expect(ids).toContain("mayotray-sheet-tier3-full");
    expect(ids).toContain("mayotray-brain");
    const expectedPaths = globSync("packages/*/dist/wasm/*.wasm", { cwd: root }).filter(path => {
      const pkg = packageOf(path.split("/").slice(0, 2).join("/"));
      return !pkg.private && pkg.name.startsWith("@mayotray/");
    }).sort();
    expect(manifest.artifacts.map(({ mayotray }) => mayotray.artifactPath).sort()).toEqual(expectedPaths);
    expect(manifest.metadata).toEqual({ origin: "declared", publication: "unpublished" });
    expect(run("--stdout")).toBe(json);
  });

  it("uses the untagged HEAD SHA in versions and canonical URLs", () => {
    for (const { id, version, urls, source } of manifest.artifacts) {
      expect(version).toBe(devVersion(packageOf(source.path).version, head));
      expect(urls).toEqual([releaseUrl(id, version)]);
    }
  });

  it("emits exact package versions and URLs with --release on an untagged HEAD", () => {
    const release = JSON.parse(run("--stdout", "--release"));
    expect(release.artifacts).toEqual(manifest.artifacts.map(artifact => {
      const version = packageOf(artifact.source.path).version;
      expect(version).toMatch(strictSemver);
      return { ...artifact, version, urls: [releaseUrl(artifact.id, version)] };
    }));
  });

  it("recognizes only exact package-version tags at HEAD", () => {
    const versions = new Set(manifest.artifacts.map(({ source }) => packageOf(source.path).version));
    const tags = [...versions].map(version => `v${version}`);
    git("--git-dir", gitDir, "tag", "unrelated-tag");
    expect(run("--stdout")).toBe(json);
    const override = ["--stdout", "--commit", "c".repeat(40)];
    const overridden = run(...override);
    for (const tag of tags) git("--git-dir", gitDir, "tag", tag);
    try {
      expect(run("--stdout")).toBe(run("--stdout", "--release"));
      expect(run(...override)).toBe(overridden);
    } finally {
      git("--git-dir", gitDir, "tag", "--delete", "unrelated-tag", ...tags);
    }
  });

  it("binds every reference to the exact bytes, ABI, package metadata and pinned build recipe", () => {
    const { packageManager } = JSON.parse(read("package.json"));
    for (const artifact of manifest.artifacts) {
      const { id, name, description, version, digest, size, urls, license, source, mayotray: metadata } = artifact;
      const pkg = packageOf(source.path);
      const bytes = read(metadata.artifactPath);
      expect(artifact, id).toEqual({
        id: expect.stringMatching(/^[a-z][a-z0-9-]*$/),
        name,
        description: pkg.description,
        version,
        media_type: "application/wasm",
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        size: bytes.byteLength,
        urls: [releaseUrl(id, version)],
        license: "MIT",
        source: { repository, commit: head, path: metadata.artifactPath.split("/").slice(0, 2).join("/") },
        capabilities: [],
        optional: false,
        mayotray: metadata,
      });
      expect(name).toMatch(/^mayotray\.[a-z]/);
      expect(description).toMatch(/\S/);
      expect(version).toMatch(strictSemver);
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(size).toBeGreaterThan(0);
      expect(urls.length).toBeGreaterThanOrEqual(1);
      for (const url of urls) expect(new URL(url).protocol).toBe("https:");
      expect(license).toBe(pkg.license);
      expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
      const module = new WebAssembly.Module(bytes);
      expect(WebAssembly.Module.imports(module)).toEqual([]);
      const entry = entrypoints[basename(metadata.artifactPath, ".wasm")] ?? "mayotray_run";
      const exports = WebAssembly.Module.exports(module);
      const expected = ["__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", entry, "memory"].sort();
      expect(exports.map(({ name }) => name).sort()).toEqual(expected);
      expect(exports.filter(({ kind }) => kind === "memory")).toEqual([{ name: "memory", kind: "memory" }]);
      expect(exports.filter(({ kind }) => kind === "function")).toHaveLength(5);
      expect(metadata).toEqual({
        package: pkg.name,
        artifactPath: expect.stringMatching(/^packages\/[^/]+\/dist\/wasm\/[^/]+\.wasm$/),
        wasmImports: 0,
        wasmExports: expected,
        toolchain: {
          blood: "0.0.30",
          bloodCommit: "0a10e4f8",
          lld: "18.1.3",
          node: "24.22.3",
          pnpm: packageManager.slice("pnpm@".length),
          flags: "--target wasm32-unknown-unknown --emit cdylib --release --opt z",
          command: `pnpm install --frozen-lockfile && pnpm --filter '${pkg.name}...' run build`,
        },
      });
      expect(readFileSync(join(directory, "assets", `${id}-${version}.wasm`)).equals(bytes)).toBe(true);
    }
  });

  it("stages the original third-party notices and license alongside Wasm", () => {
    for (const [asset, source] of Object.entries({
      LICENSE: "LICENSE",
      "NOTICE-runtime": "blood/NOTICE-runtime",
      "NOTICE-calendar": "packages/calendar/NOTICE",
      "NOTICE-calendar-zone-data": "blood/mayotray_calendar/zone-data/NOTICE",
      "NOTICE-sheet-blood": "packages/sheet/NOTICE-blood",
      "NOTICE-pdf": "packages/pdf/NOTICE",
      "NOTICE-sheet": "blood/mayotray_sheet/NOTICE",
      "NOTICE-sheet-zone-data": "blood/mayotray_sheet/zone-data/NOTICE",
      "NOTICE-sql": "packages/sql/NOTICE",
      "NOTICE-table": "packages/table/NOTICE",
      "NOTICE-video": "packages/video/NOTICE",
    })) {
      expect(readFileSync(join(directory, "assets", asset))).toEqual(read(source));
    }
  });

  it("requires the full catalog unless --allow-partial is explicit and strips build metadata only for dev versions", () => {
    const fixture = join(directory, "partial");
    const fixtureScript = join(fixture, "scripts/wasm-manifest.mjs");
    const path = "packages/brain/dist/wasm/mayotray_brain.wasm";
    mkdirSync(join(fixture, "scripts"), { recursive: true });
    mkdirSync(join(fixture, "packages/brain/dist/wasm"), { recursive: true });
    cpSync(script, fixtureScript);
    cpSync(join(root, "scripts/wasm-notices.mjs"), join(fixture, "scripts/wasm-notices.mjs"));
    cpSync(join(root, "package.json"), join(fixture, "package.json"));
    writeFileSync(join(fixture, "packages/brain/package.json"), JSON.stringify({
      ...packageOf("packages/brain"), version: "0.3.0+build.001",
    }));
    writeFileSync(join(fixture, path), Buffer.from("0061736d01000000", "hex"));
    const commit = "0123456abcdef0123456789abcdef0123456789a";
    const partial = (...args) => spawnSync(process.execPath, [fixtureScript, "--stdout", "--commit", commit, ...args],
      { cwd: fixture, encoding: "utf8", env: { ...process.env, GIT_DIR: gitDir } });
    const incomplete = partial();
    expect(incomplete.status).toBe(1);
    expect(incomplete.stdout).toBe("");
    expect(incomplete.stderr).toContain("packages/sheet/dist/wasm/tier3_full.wasm");
    const dev = partial("--allow-partial");
    expect(dev.status, dev.stderr).toBe(0);
    expect(JSON.parse(dev.stdout).artifacts).toMatchObject([{ id: "mayotray-brain", version: "0.3.0-dev.g0123456" }]);
    expect("0.3.0-dev.g0123456").toMatch(strictSemver);
    expect("0.3.0-dev.0123456").not.toMatch(strictSemver);
    const release = partial("--allow-partial", "--release");
    expect(release.status, release.stderr).toBe(0);
    expect(JSON.parse(release.stdout).artifacts).toMatchObject([{ id: "mayotray-brain", version: "0.3.0+build.001" }]);
  });

  it("uses distinct dev versions for different commit overrides without changing digests or sizes", () => {
    const base = "https://example.test/releases/wasm/";
    const artifactsFor = commit => JSON.parse(run("--stdout", "--commit", commit, "--base-url", base.slice(0, -1))).artifacts;
    const commits = ["a".repeat(40), "b".repeat(40)];
    const [first, second] = commits.map(artifactsFor);
    for (const [index, artifacts] of [first, second].entries()) {
      const commit = commits[index];
      expect(artifacts).toEqual(manifest.artifacts.map(artifact => {
        const version = devVersion(packageOf(artifact.source.path).version, commit);
        return { ...artifact, version, source: { ...artifact.source, commit },
          urls: [`${base}${encodeURIComponent(`${artifact.id}-${version}.wasm`)}`] };
      }));
    }
    expect(first.map(({ version }) => version)).not.toEqual(second.map(({ version }) => version));
  });

  it("rejects malformed commit overrides and insecure base URLs", () => {
    for (const args of [["--commit", "abcdef"], ["--base-url", "http://example.test"],
      ["--base-url", "https://user:password@example.test/"], ["--base-url", "https://example.test/?x=1"]]) {
      const result = spawnSync(process.execPath, [script, "--stdout", ...args], { cwd: root, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(args[0]);
    }
  });

  it("rejects tampering even if the file has exactly the expected size", () => {
    const artifact = manifest.artifacts.find(({ id }) => id === "mayotray-sheet-tier3-full");
    const bytes = read(artifact.mayotray.artifactPath);
    expect(() => verifyWasmIdentity(artifact, bytes)).not.toThrow();
    expect(() => verifyWasmIdentity(artifact, bytes.subarray(1))).toThrow("Wasm size mismatch");
    bytes[bytes.length - 1] ^= 1;
    expect(() => verifyWasmIdentity(artifact, bytes)).toThrow("Wasm digest mismatch");
  });
});
