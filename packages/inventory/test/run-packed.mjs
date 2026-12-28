import assert from "node:assert/strict";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { fulfill } from "./fulfillment.ts";

const result = fulfill(loadInventoryWasm(), loadLedgerWasm());
const [shipment] = result.shipment.diff.shipments;
assert.deepEqual(shipment.valuation.map(({ lot, amount }) => [lot.lotId, amount]), [["z", "327"], ["a", "236"]]);
assert.deepEqual(result.trial.totals, [{ currency: "USD", credits: "563", debits: "563" }]);
assert.equal(result.stock.available, "6");
assert.equal(result.build.maxBuildable, "1");
assert.deepEqual(result.build.shortages, [{ sku: "bolt", available: "6", required: "10", shortage: "4" }]);
process.stdout.write(JSON.stringify(result));
