import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSheetKit } from "../dist/index.js";

assert.equal(process.versions.tz, "2026e", "use Node 24.22.3 for the pinned ICU oracle");
const module = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/tier3_full.wasm", import.meta.url)));
const kit = createSheetKit(module);
const data = readFileSync(new URL("../../../blood/mayotray_sheet/fn/volatile_zones.blood", import.meta.url), "utf8");
const index = data.match(/VOLATILE_ZONE_INDEX: str = "([^"]+)"/)[1];
const zones = index.match(/.{43}/g).map(record => record.slice(0, 32).trim());
assert.equal(new Set(zones).size, 637);
const formats = zones.map(timeZone => new Intl.DateTimeFormat("en-US", {
  timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric",
}));
const ctx = { clockMs: "0", seed: "41", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ names: [], ctx });
const edits = zones.map((zone, i) => ({ op: "set", sheetId: 1, row: i + 1, col: 1, input: `=NOW("${zone}")` }));
const clocks = [-2203891200, -86400, 0, 315532800, 1667808000, 1710053999, 1710054000, 1796110200, 4108768200, 4117955400];
const view = new DataView(new ArrayBuffer(8));
for (const seconds of clocks) {
  const clockMs = seconds * 1000;
  const result = kit.apply({ state, ctx: { ...ctx, clockMs: String(clockMs) }, baseTx: "0", edits });
  assert.equal(result.state.cells.length, zones.length);
  for (const [i, format] of formats.entries()) {
    const { year, month, day, hour, minute, second } = Object.fromEntries(
      format.formatToParts(clockMs).map(({ type, value }) => [type, Number(value)]),
    );
    const serial = Date.UTC(year, month - 1, day) / 86400000 + 25569 + (hour * 3600 + minute * 60 + second) / 86400;
    view.setFloat64(0, serial);
    const bits = view.getBigUint64(0).toString(16).padStart(16, "0");
    assert.deepEqual(result.state.cells[i].value, ["number", bits], `${zones[i]} at ${clockMs}`);
  }
}
console.log(`ICU ${process.versions.tz}: ${zones.length} zones × ${clocks.length} clocks match exactly`);
