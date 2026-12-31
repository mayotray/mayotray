import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toolchain } from "./wasm-manifest.mjs";
import {
  applyPackageMetadata, assertReleaseVersion, formatReleaseVersion, internalDependencyRange,
  nextReleaseVersion, parseInstallerBlood, parsePinnedBlood, parseReleaseVersion, pinnedBlood,
  rangeSatisfiesRelease,
} from "./versioning.mjs";
import { npmPublishArgs } from "./npm-release.mjs";

describe("Blood-aligned package versions", () => {
  it("parses rev identifiers with numeric N", () => {
    expect(parseReleaseVersion("0.0.28-rev.1")).toEqual({ blood: "0.0.28", rev: 1, version: "0.0.28-rev.1" });
    expect(parseReleaseVersion("0.0.28-rev.10")).toEqual({ blood: "0.0.28", rev: 10, version: "0.0.28-rev.10" });
    expect(parseReleaseVersion("0.0.28")).toBeUndefined();
    expect(parseReleaseVersion("0.0.28-rev.0")).toBeUndefined();
    expect(parseReleaseVersion("0.0.28-rev.01")).toBeUndefined();
    expect(parseReleaseVersion("0.3.0")).toBeUndefined();
    expect(parseReleaseVersion("0.0.28-rev.1.2")).toBeUndefined();
  });

  it("starts at rev.1 for a new Blood version and increments N otherwise", () => {
    expect(nextReleaseVersion("0.3.0", "0.0.28")).toBe("0.0.28-rev.1");
    expect(nextReleaseVersion("0.0.28", "0.0.28")).toBe("0.0.28-rev.1");
    expect(nextReleaseVersion("0.0.28-rev.1", "0.0.28")).toBe("0.0.28-rev.2");
    expect(nextReleaseVersion("0.0.28-rev.9", "0.0.28")).toBe("0.0.28-rev.10");
    expect(nextReleaseVersion("0.0.28-rev.4", "0.0.29")).toBe("0.0.29-rev.1");
    expect(formatReleaseVersion("0.0.29", 1)).toBe("0.0.29-rev.1");
  });

  it("refuses a plain Blood version that would outrank every rev", () => {
    expect(() => assertReleaseVersion("0.0.28", "0.0.28")).toThrow(/outranks every 0\.0\.28-rev\.N/);
    expect(() => assertReleaseVersion("0.3.0", "0.0.28")).toThrow(/Expected 0\.0\.28-rev\.N/);
    expect(() => assertReleaseVersion("0.0.29-rev.1", "0.0.28")).toThrow(/does not match pinned Blood 0\.0\.28/);
    expect(assertReleaseVersion("0.0.28-rev.2", "0.0.28")).toEqual({
      blood: "0.0.28", rev: 2, version: "0.0.28-rev.2",
    });
  });

  it("records Blood on the package and uses caret ranges that actually match revs", () => {
    expect(applyPackageMetadata('{\n  "version": "0.3.0",\n  "license": "MIT"\n}\n', {
      version: "0.0.28-rev.1", blood: "0.0.28",
    })).toBe('{\n  "version": "0.0.28-rev.1",\n  "blood": "0.0.28",\n  "license": "MIT"\n}\n');
    expect(applyPackageMetadata('{\n  "version": "0.0.28-rev.1",\n  "blood": "0.0.27"\n}\n', {
      version: "0.0.28-rev.2", blood: "0.0.28",
    })).toBe('{\n  "version": "0.0.28-rev.2",\n  "blood": "0.0.28"\n}\n');
    expect(internalDependencyRange("0.0.28-rev.1")).toBe("^0.0.28-rev.1");
    expect(rangeSatisfiesRelease("^0.0.28-rev.1", "0.0.28-rev.1")).toBe(true);
    expect(rangeSatisfiesRelease("^0.0.28-rev.1", "0.0.28-rev.2")).toBe(true);
    expect(rangeSatisfiesRelease("0.0.28-rev.1", "0.0.28-rev.1")).toBe(true);
    expect(rangeSatisfiesRelease("^0.0.28", "0.0.28-rev.1")).toBe(false);
    expect(rangeSatisfiesRelease("^0.0.28-rev.1", "0.0.29-rev.1")).toBe(false);
    expect(rangeSatisfiesRelease("workspace:^", "0.0.28-rev.1")).toBe(false);
  });

  it("reads the pinned Blood toolchain and installer together", () => {
    expect(parsePinnedBlood('export const toolchain = {\n  blood: "0.0.28",\n  bloodCommit: "b6a0044a",\n};\n'))
      .toBe("0.0.28");
    expect(parseInstallerBlood("version=0.0.28\narchive=blood-$version-linux-x86_64.tar.gz\n")).toBe("0.0.28");
    expect(pinnedBlood()).toBe(toolchain.blood);
    expect(toolchain.blood).toBe("0.0.28");
  });

  it("publishes every rev under latest so npm install gets it", () => {
    expect(npmPublishArgs("host-0.0.28-rev.1.tgz", "publish")).toEqual([
      "publish", "host-0.0.28-rev.1.tgz", "--access", "public", "--registry", "https://registry.npmjs.org/",
      "--ignore-scripts", "--userconfig", "/dev/null", "--tag", "latest",
    ]);
    expect(npmPublishArgs("host-0.0.28-rev.1.tgz", "dry-run").at(-1)).toBe("--dry-run");
    expect(npmPublishArgs("host-0.0.28-rev.1.tgz", "dry-run")).toContain("--tag");
    expect(npmPublishArgs("host-0.0.28-rev.1.tgz", "stage")[0]).toBe("stage");
  });

  it("does not treat a later numeric identifier as smaller than 9", () => {
    const nine = parseReleaseVersion("0.0.28-rev.9");
    const ten = parseReleaseVersion("0.0.28-rev.10");
    expect(nine.rev < ten.rev).toBe(true);
  });
});

describe("applyPackageMetadata", () => {
  it("keeps surrounding package.json text", () => {
    const directory = mkdtempSync(join(tmpdir(), "mayotray-version-"));
    mkdirSync(join(directory, "packages/host"), { recursive: true });
    const file = join(directory, "packages/host/package.json");
    writeFileSync(file, '{\n  "name": "@mayotray/host",\n  "version": "0.3.0"\n}\n');
    const next = applyPackageMetadata(readFileSync(file, "utf8"), { version: "0.0.28-rev.1", blood: "0.0.28" });
    expect(JSON.parse(next)).toMatchObject({
      name: "@mayotray/host", version: "0.0.28-rev.1", blood: "0.0.28",
    });
  });
});
