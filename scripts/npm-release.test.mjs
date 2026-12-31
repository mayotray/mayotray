import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertPackage } from "./npm-release.mjs";

const tray = JSON.parse(readFileSync(join(import.meta.dirname, "../packages/tray/package.json"), "utf8"));

it.each(["0.2.9", "0.3.0-rc.1", "0.3.0"])("blocks Tray before checking live packages at %s", version => {
  expect(() => assertPackage({ ...tray, version }, "tray", version)).toThrow("past 0.3.0");
});

it.each(["0.3.1-rc.1", "0.3.1", "0.4.0", "1.0.0"])("requires the coordinated Host and Sheet at %s", version => {
  const pkg = { ...tray, version };
  expect(() => assertPackage(pkg, "tray", version)).not.toThrow();
  const dependencies = Object.fromEntries(Object.keys(pkg.dependencies).map(name => [name, `^${version}`]));
  expect(() => assertPackage({ ...pkg, dependencies }, "tray", version, true)).not.toThrow();
  for (const name of ["@mayotray/host", "@mayotray/sheet"]) {
    const stale = { ...dependencies, [name]: "^0.3.0" };
    expect(() => assertPackage({ ...pkg, dependencies: stale }, "tray", version, true)).toThrow(name);
    const optionalDependencies = { [name]: "^0.3.0" };
    expect(() => assertPackage({ ...pkg, dependencies, optionalDependencies }, "tray", version, true)).toThrow(name);
  }
});
