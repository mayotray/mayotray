import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { compileBuild, createDurableHost, HostError } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";

const module = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
const kit = createSheetKit(module);
export const doc = "forecast";
export const options = {
  doc, kit, brain: createBrainPort(module), engine: kit.info().engine, tier: kit.info().tier, build: "test",
  actor: "editor", authorize: () => true, requireBuild: true,
  sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
};
export const set = (input: string, col = 1) => ({ op: "set" as const, sheetId: 1, row: 1, col, input });
export const command = (baseTx: string, value: string, requestId = `write-${baseTx}`) =>
  ({ requestId, baseTx, edits: [set(value)] });
export const writes = 100;

if (import.meta.main) {
  const [, , path, actor] = process.argv;
  if (process.send) {
    process.send("opening");
    await once(process, "message");
  }
  using storage = createSqliteStore({ path: path! });
  const host = createDurableHost({ ...options, storage, actor: actor! });
  if (actor === "crash" || actor === "lost") {
    if (actor === "crash") {
      storage.database.function("interrupt", () => process.exit(71));
      storage.database.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON mayotray_receipts
        BEGIN SELECT interrupt(); END`);
    }
    await host.apply(command("1", "17", actor));
    process.exit(72);
  }
  let conflicts = 0;
  process.send!("opened");
  await once(process, "message");
  let current = await host.read();
  process.send!("ready");
  await once(process, "message");
  for (let i = 0; i < writes;) {
    const before = Number(current.state.cells[0]?.input ?? 0);
    const input = command(current.revision.tx, String(before + 1), `${actor}-${i}`);
    try {
      const result = await host.apply(input);
      assert.equal(await host.apply(input), result);
      i++;
    } catch (error) {
      if (!(error instanceof HostError) || error.code !== "Conflict") throw error;
      conflicts++;
    }
    current = await host.read();
  }
  process.send!({ conflicts });
}
