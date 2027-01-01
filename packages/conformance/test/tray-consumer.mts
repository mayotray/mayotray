import assert from "node:assert/strict";
import { loadBrainWasm } from "@mayotray/brain/node";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import * as sdk from "@mayotray/tray";
import { openSqliteTray, type SqliteTrayOptions } from "@mayotray/tray/sqlite";
import { openSqliteTray as reopen } from "@mayotray/tray/sqlite/node";

assert.equal(typeof sdk.openTray, "function");
assert(!("openSqliteTray" in sdk));
assert(!("createSqliteCoordinator" in sdk));
const deliveries: string[] = [];
const options: SqliteTrayOptions = {
  path: "tray.sqlite",
  wasm: { brain: loadBrainWasm(), link: loadLinkWasm(), sheet: loadSheetWasm("tier0_calc") },
  authorizeOperation(input) {
    if (input.phase === "commit" && input.relatedDocs?.[0]?.linkId) deliveries.push(input.relatedDocs[0].linkId);
    return input.origin === "tray";
  },
};
const tray = await openSqliteTray(options);
const overlay: sdk.TrayOverlay = sdk.emptyOverlay();
const coordinator: sdk.TrayCoordinator = sdk.createMemoryCoordinator();
assert.equal(coordinator.protocol, "mayotray.tray.cas/2");
coordinator.saveRegistry(coordinator.registry(), coordinator.version(), { overlay });
assert.deepEqual(coordinator.read().overlay, overlay);
const expected: sdk.Scalar = { kind: "floatBits", value: "4045000000000000" };
try {
  const source = await tray.create("sheet", "source");
  const target = await tray.create("sheet", "target");
  await source.set("A1", "21");
  await source.set("B1", "=A1*2");
  const result: sdk.TrayStatus = await tray.link(source.cell("B1"), target.cell("A1"), {
    id: "double", expect: { type: "number", max: "9007199254740992" }, expectOutput: { type: "integer" },
  });
  const status: sdk.Settlement = result;
  assert.equal(result.coverage.target?.kind, "complete");
  assert.equal(result.pins.length, 2);
  assert(result.publishable);
  assert(Object.isFrozen(result.pending) && Object.isFrozen(result.pins[0]) && Object.isFrozen(result.findings));
  assert(await tray.canPublish("target", "strict"));
  assert(status.settled);
  assert.deepEqual(status.initializing, []);
  assert.deepEqual(deliveries, ["double"]);
  assert.deepEqual(status.pending, []);
  assert.deepEqual(status.failed, []);
  assert.deepEqual(await source.read("B1"), expected);
  assert.deepEqual(await target.read("A1"), expected);
} finally {
  tray.close();
}
using cold = await reopen(options);
assert((await cold.settle()).settled);
assert(await cold.canPublish("target", "allowWarnings"));
assert.deepEqual(cold.registry().links.map(link => link.id), ["double"]);
assert.equal(cold.registry().cursors[0]?.lastApplied?.sourceRev.tx, "2");
assert.equal((await cold.host("target").head()).tx, "1");
assert.deepEqual(await cold.open("target").read("A1"), expected);
