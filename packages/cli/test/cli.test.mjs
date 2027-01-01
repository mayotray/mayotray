import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

it("removes a partial PDF on disk-full and retries without replacing existing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-pdf-"));
  const out = join(dir, "report.pdf");
  const input = JSON.stringify({ kind: "layout", blocks: [{ kind: "text", text: "Review" }] });
  const fault = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, bytes, options) => {
      write(file, bytes.subarray(0, 8), options);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    syncBuiltinESMExports();
  `;
  const render = (...flags) => spawnSync(process.execPath, [...flags, bin, "render", "-", "--out", out], { encoding: "utf8", input });
  try {
    const failed = render("--import", `data:text/javascript,${encodeURIComponent(fault)}`);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("I/O ENOSPC");
    expect(readdirSync(dir)).toEqual([]);
    expect(render().status).toBe(0);
    const complete = readFileSync(out);
    expect(complete.length).toBeGreaterThan(8);
    expect(render().stderr).toContain("I/O EEXIST");
    expect(readFileSync(out)).toEqual(complete);
    expect(readdirSync(dir)).toEqual(["report.pdf"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
