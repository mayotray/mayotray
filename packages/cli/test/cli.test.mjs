import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { capture, groups } from "./captures.mjs";

const bin = fileURLToPath(new URL("../dist/main.js", import.meta.url));
it.each(["--version", "-V"])("prints the package version for %s", arg => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, arg], { encoding: "utf8" });
  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: `${version}\n`, stderr: "" });
});

it.each(["--skill", "skill"])("prints the exact checkout skill for %s", arg => {
  const expected = readFileSync(new URL("../../../.agents/skills/mayotray/SKILL.md", import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, arg]);
  expect(status).toBe(0);
  expect(stderr.length).toBe(0);
  expect(stdout).toEqual(expected);
});

it.each(groups)("captures exact %s output and exit status", async group => {
  await capture(group, bin);
}, 30_000);
