import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { expect, it } from "vitest";

it("replays the SQLite shrunk counterexample with the bug planted and then fixed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-judge-"));
  const trace = join(dir, "replays.jsonl");
  const probe = `
    import child from "node:child_process";
    import { appendFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = child.spawnSync;
    child.spawnSync = (command, args, options) => {
      const result = spawn(command, args, options);
      const { PLANT_BUG: plant, PBT_REPLAY: replay } = options.env;
      const output = (result.stdout ?? "") + "\\n" + (result.stderr ?? "");
      appendFileSync(process.env.JUDGE_TRACE, JSON.stringify({ args, plant, replay, output, status: result.status }) + "\\n");
      return result;
    };
    syncBuiltinESMExports();
  `;
  try {
    const judge = fileURLToPath(new URL("../judge.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(probe)}`, judge, "--plant-bug", "--suite=sqlite",
    ], { env: { ...process.env, JUDGE_TRACE: trace, PBT_REPLAY: "tpbt2_inherited", FORCE_COLOR: "0" }, timeout: 45_000 });
    expect(stdout).toContain("sqlite: 1 distinct planted failures");
    const calls = (await readFile(trace, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line) as {
      args: string[]; plant: string; replay?: string; output: string; status: number;
    });
    expect(calls).toHaveLength(3);
    const [explore, planted, fixed] = calls;
    const exploration = stripVTControlCharacters(explore!.output);
    const [, token, path, title] = exploration.match(/PBT_REPLAY=(tpbt2_[\w-]+) npx vitest run '([^']+)' -t '([^']+)'/) ?? [];
    expect(token).toBeTruthy();
    expect(explore).toMatchObject({ plant: "1", status: 1 });
    expect(explore!.replay).toBeUndefined();
    const args = ["exec", "vitest", "run", path, "--hideSkippedTests", "-t", title];
    expect(planted).toMatchObject({ args, plant: "1", replay: token, status: 1 });
    expect(fixed).toMatchObject({ args, plant: "0", replay: token, status: 0 });
    const minimal = exploration.match(/Minimal counterexample:\n\s+([^\n]+)/)?.[1];
    expect(minimal).toBeTruthy();
    expect(stripVTControlCharacters(planted!.output)).toContain(minimal!);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 50_000);
