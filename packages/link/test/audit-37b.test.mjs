import { expect, it } from "vitest";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";

const link = createLink(loadLinkWasm());
const element = { sheetCell: { sheetId: 1, row: 1, col: 1 } };
const state = link.add(link.init(), ["a", "b"].map(id => ({
  id, enabled: true, mode: "push", transform: "",
  source: { doc: "s", element }, target: { doc: "t", element },
})));
const sourceRev = { tx: "1", digest: "a".repeat(64), engine: "source/1" };
const targetRev = { tx: "1", digest: "b".repeat(64), engine: "target/1" };
const record = (linkId, revision) => ({
  linkId, sourceRev, outcome: { kind: "applied", targetTx: revision.tx, targetRev: revision },
});

it.each([{ digest: "c".repeat(64) }, { engine: "target/2" }])("checks pin identity across serial, batch and validate: %j", change => {
  const first = record("a", targetRev);
  const conflicting = record("b", { ...targetRev, ...change });
  const saved = link.recordDelivery({ state, ...first });
  const other = link.recordDelivery({ state, ...conflicting });
  const invalid = { ...state, cursors: [...saved.cursors, ...other.cursors] };
  const mismatch = expect.objectContaining({ code: "RevisionMismatch", details: { tx: "1" } });
  expect(() => link.validate(invalid)).toThrow(mismatch);
  expect(() => link.recordDeliveries({ state: invalid, deliveries: [] })).toThrow(mismatch);
  expect(() => link.recordDeliveries({ state, deliveries: [first, conflicting] })).toThrow(mismatch);
  const later = { ...first, sourceRev: { ...sourceRev, tx: "2" } };
  expect(() => link.recordDeliveries({ state, deliveries: [later, conflicting] })).toThrow(mismatch);
  expect(() => link.recordDelivery({ state: saved, ...conflicting })).toThrow(mismatch);
  expect(() => link.recordDelivery({ state: saved, ...conflicting, linkId: "a" })).toThrow(mismatch);
  const valid = link.recordDelivery({ state: saved, ...record("b", targetRev) });
  expect(valid).toEqual(link.recordDeliveries({ state, deliveries: [first, record("b", targetRev)] }));
});
