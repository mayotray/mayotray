import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const core = "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)";
const releasePattern = new RegExp(`^(${core})-rev\\.([1-9]\\d*)$`);
const corePattern = new RegExp(`^${core}$`);
const pinPattern = new RegExp(`^\\s*blood:\\s*"(${core})"\\s*,`, "m");
const installerPattern = new RegExp(`^version=(${core})$`, "m");

export const parsePinnedBlood = source => pinPattern.exec(source)?.[1];
export const parseInstallerBlood = source => installerPattern.exec(source)?.[1];

export function parseReleaseVersion(version) {
  const match = releasePattern.exec(version ?? "");
  return match ? { blood: match[1], rev: Number(match[5]), version } : undefined;
}

export function formatReleaseVersion(blood, rev) {
  assert(corePattern.test(blood), `Invalid Blood version ${blood}`);
  assert(Number.isInteger(rev) && rev >= 1, `Revision must be an integer >= 1, got ${rev}`);
  return `${blood}-rev.${rev}`;
}

export function nextReleaseVersion(current, blood) {
  assert(corePattern.test(blood), `Invalid Blood version ${blood}`);
  const parsed = parseReleaseVersion(current);
  return formatReleaseVersion(blood, parsed?.blood === blood ? parsed.rev + 1 : 1);
}

export function assertReleaseVersion(version, blood) {
  assert.notEqual(version, blood, `Refusing ${version}: a plain Blood version outranks every ${blood}-rev.N`);
  const parsed = parseReleaseVersion(version);
  assert(parsed, `Expected ${blood}-rev.N with numeric N >= 1, got ${JSON.stringify(version)}`);
  assert.equal(parsed.blood, blood, `Release ${version} does not match pinned Blood ${blood}`);
  return parsed;
}

export function applyPackageMetadata(text, { version, blood }) {
  assertReleaseVersion(version, blood);
  let next = text.replace(/("version"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(version)}`);
  if (/"blood"\s*:/.test(next)) {
    next = next.replace(/("blood"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(blood)}`);
  } else {
    next = next.replace(/("version"\s*:\s*"[^"]*")/, `$1,\n  "blood": ${JSON.stringify(blood)}`);
  }
  return next;
}

export function internalDependencyRange(version) {
  assert(parseReleaseVersion(version), `Internal ranges cannot target ${JSON.stringify(version)}`);
  return `^${version}`;
}

export function rangeSatisfiesRelease(range, version) {
  if (range === version || range === `^${version}`) return true;
  const current = parseReleaseVersion(version);
  const floor = parseReleaseVersion(/^\^(.+)$/.exec(range ?? "")?.[1] ?? range);
  return Boolean(current && floor && floor.blood === current.blood && floor.rev <= current.rev);
}

export function publicPackages(base = root) {
  return globSync("packages/*/package.json", { cwd: base }).sort().flatMap(path => {
    const file = join(base, path);
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    return pkg.private === true ? [] : [{ dir: path.split("/")[1], file, pkg }];
  });
}

export function pinnedBlood(base = root) {
  const blood = parsePinnedBlood(readFileSync(join(base, "scripts/wasm-manifest.mjs"), "utf8"));
  const installer = parseInstallerBlood(readFileSync(join(base, "scripts/install-blood.sh"), "utf8"));
  assert(blood, "Missing Blood pin in scripts/wasm-manifest.mjs");
  assert.equal(installer, blood, `install-blood.sh version ${installer} does not match toolchain.blood ${blood}`);
  return blood;
}

export function previousReleaseTag(cwd = root) {
  const tags = execFileSync("git", ["tag", "-l", "v*", "--sort=v:refname"], { cwd, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
  return tags.at(-1);
}

export function packagesChangedSince(tag, base = root) {
  const published = new Set(publicPackages(base).map(pkg => pkg.dir));
  if (!tag) return [...published].sort();
  const files = execFileSync("git", ["diff", "--name-only", tag, "--", "packages"], { cwd: base, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
  return [...new Set(files.map(file => file.split("/")[1]).filter(dir => published.has(dir)))].sort();
}

const changelogIntro = `All public \`@mayotray/*\` packages share one lockstep version: \`<Blood version>-rev.<N>\`.
See [Versioning](docs/VERSIONING.md).

Each release records the Blood toolchain it was built with. All packages are published
together; **Packages with changes** names those whose source actually changed since the
previous tag, not every package that received the bump.
`;

function changelogEntry({ version, blood, changed, date }) {
  const names = changed.map(dir => `- \`@mayotray/${dir}\``).join("\n");
  return `## ${version} — ${date}

Blood toolchain: **${blood}**

Lockstep release of every public \`@mayotray/*\` package. \`npm install @mayotray/<pkg>\`
installs this rev via the \`latest\` dist-tag. Do not use a range like \`^${blood}\`;
it does not match \`-rev.N\` pre-releases. Use \`${internalDependencyRange(version)}\` or an exact pin.

### Packages with changes

${names || "- _(version bump only)_"}
`;
}

function withChangelogEntry(existing, entry, version) {
  if (existing.includes(`## ${version} `) || existing.includes(`## ${version}\n`)) return existing;
  if (!existing.trim()) return `# Changelog\n\n${changelogIntro}\n${entry}`;
  const at = existing.search(/\n## /);
  if (at === -1) return `${existing.trimEnd()}\n\n${entry}`;
  return `${existing.slice(0, at + 1)}${entry}\n${existing.slice(at + 1)}`;
}

function replaceAll(text, search, replacement) {
  return text.split(search).join(replacement);
}

export function bumpRelease({ base = root, date = new Date().toISOString().slice(0, 10), dryRun = false } = {}) {
  const blood = pinnedBlood(base);
  const packages = publicPackages(base);
  assert(packages.length > 0, "No public packages");
  const current = packages[0].pkg.version;
  assert(packages.every(pkg => pkg.pkg.version === current), "Public packages are not at one version");
  const version = nextReleaseVersion(current, blood);
  const previous = previousReleaseTag(base);
  const changed = packagesChangedSince(previous, base);
  const updates = new Map();
  const read = path => updates.get(path) ?? readFileSync(join(base, path), "utf8");
  const patch = (path, next) => updates.set(path, next);

  for (const { dir, file, pkg } of packages) {
    const path = relative(base, file);
    const next = applyPackageMetadata(read(path), { version, blood });
    assert.equal(JSON.parse(next).version, version);
    assert.equal(JSON.parse(next).blood, blood);
    patch(path, next);
    const replacements = [
      [`${pkg.name}@${current}`, `${pkg.name}@${version}`],
      [`${pkg.name}\` ${current}`, `${pkg.name}\` ${version}`],
    ];
    for (const source of globSync("packages/" + dir + "/**/*.{md,ts,mjs,js}", { cwd: base })) {
      if (source.split("/").some(part => part === "dist" || part === "node_modules")) continue;
      let text = read(source);
      let next = text;
      for (const [from, to] of replacements) {
        if (from !== to) next = replaceAll(next, from, to);
      }
      if (next !== text) patch(source, next);
    }
  }

  const gitRef = `github:mayotray/mayotray@v${current}`;
  const nextRef = `github:mayotray/mayotray@v${version}`;
  if (gitRef !== nextRef) {
    for (const { dir } of packages) {
      const path = `packages/${dir}/README.md`;
      if (!existsSync(join(base, path))) continue;
      const text = read(path);
      if (!text.includes(gitRef)) continue;
      patch(path, replaceAll(text, gitRef, nextRef));
    }
  }

  patch("CHANGELOG.md", withChangelogEntry(existsSync(join(base, "CHANGELOG.md")) ? read("CHANGELOG.md") : "",
    changelogEntry({ version, blood, changed, date }), version));

  if (!dryRun) {
    for (const [file, next] of updates) writeFileSync(join(base, file), next);
  }
  return { blood, current, version, previous, changed, files: [...updates.keys()] };
}
