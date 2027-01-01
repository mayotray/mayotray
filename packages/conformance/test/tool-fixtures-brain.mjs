import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const brain = createBrain({ wasm: loadBrainWasm() });
const start = { engine: "mayotray.table/1", digest: "a".repeat(64), tx: "63", recordedAtMs: "100" };
const end = { ...start, digest: "b".repeat(64), tx: "64" };
const links = [{ base: start, revision: end }];
const plan = {
  method: "apply", head: start, baseTx: start.tx, at: null, sourceHead: null, fingerprint: "c".repeat(64), prior: null,
};
const cases = {
  plan: [plan, { ...plan, prior: { fingerprint: plan.fingerprint, tx: end.tx } }],
  window: [{ after: start.tx, through: end.tx }],
  verify: [{ start, links, end }],
  checkRead: [{ floor: end.tx, at: end.tx, head: "18446744073709551615" }],
  verifyRetained: [{ anchor: end, entries: [{ ...links[0], actor: "operator", receiptId: "edit" }], end }],
};

export const fixtures = Object.fromEntries(Object.entries(cases).map(([verb, requests]) => [
  `mayotray.brain.${verb}`, () => requests.map(input => ({ input, output: brain[verb](input) })),
]));
