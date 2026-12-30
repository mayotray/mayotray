import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const probe = fileURLToPath(new URL("./sqlite-paths.mjs", import.meta.url));
const bun = process.env.MAYOTRAY_BUN ?? (spawnSync("bun", ["--version"]).status === 0 ? "bun" : undefined);

it.each([process.execPath, ...(bun ? [bun] : [])])("opens only literal SQLite paths with %s", runtime => {
  execFileSync(runtime, [probe]);
});
