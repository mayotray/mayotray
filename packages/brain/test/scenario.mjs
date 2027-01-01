import { createBrain } from "@mayotray/brain";
import { buildDigest, canonical, compileBuild, HostError } from "@mayotray/host";

export async function scenario(bytes) {
  const wasm = compileBuild(bytes);
  const brain = createBrain({ wasm });
  const start = { tx: "9007199254740993", engine: "mayotray.table/1", digest: "a".repeat(64), recordedAtMs: "0" };
  const end = { ...start, tx: "9007199254740994", digest: "b".repeat(64) };
  const links = [{ base: start, revision: end }];
  const request = {
    method: "apply", head: start, baseTx: start.tx, at: null, sourceHead: null, fingerprint: "f".repeat(64), prior: null,
  };
  let refusal;
  try {
    brain.checkRead({ floor: end.tx, head: end.tx, at: start.tx });
  } catch (error) {
    if (!(error instanceof HostError) || error.code !== "BelowFloor") throw error;
    refusal = { code: error.code, details: error.details };
  }
  return canonical({
    build: await buildDigest(wasm),
    plan: brain.plan(request),
    reuse: brain.plan({ ...request, prior: { tx: end.tx, fingerprint: request.fingerprint } }),
    window: brain.window({ after: start.tx, through: end.tx }),
    verify: brain.verify({ start, links, end }),
    read: createBrain({ wasm: bytes }).checkRead({ floor: end.tx, head: end.tx, at: end.tx }),
    retained: brain.verifyRetained({ anchor: end, entries: links, end }),
    refusal,
  });
}
