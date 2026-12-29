import { createVideo, videoWasmUrl, type Edit, type Profile, type Snapshot } from "@mayotray/video";
import { digest, json, preview, requireInput, wasm, type Options, type Report } from "./contract.js";

export function video(state: Snapshot, args: Options): Report {
  const kit = createVideo({ wasm: wasm(videoWasmUrl) });
  const profile = args.query ? json(args.query) as Profile : undefined;
  function audit(state: Snapshot): Report {
    kit.validate({ state });
    const counts = { assets: state.assets.length, clips: state.clips.length, markers: state.markers.length };
    const base = { summary: `video · tx ${state.tx}`, digest: digest(state), counts };
    if (profile) {
      const { segments } = kit.compile({ state, profile });
      return { ...base, items: segments.map(segment => ({ ...segment })) };
    }
    if (args.verb !== "inspect") return base;
    const items = [
      ...state.assets.map(({ digest, duration }) => ({ kind: "asset", digest, duration })),
      ...state.clips.map(({ id, digest, sourceIn, sourceOut, start, rate, track, lane }) =>
        ({ kind: "clip", id, digest, sourceIn, sourceOut, start, rate, track, lane })),
      ...state.markers.map(({ id, lock, digest, at }) => ({ kind: "marker", id, lock, digest, at })),
    ];
    return { ...base, items };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  kit.validate({ state });
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: state.ctx, edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const target = json(args.target!);
  const base = { summary: `video · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "trace") {
    const { id, from, at } = target;
    requireInput(Object.keys(target).length === 3 && typeof id === "string" && typeof at === "number" &&
      (from === "timeline" || from === "source"), "Expected --target {id,from,at}");
    return { ...base, items: [{ id, from, at, time: kit.mapTime({ state, id, from, at }) }] };
  }
  const { digest: asset, sourceIn, sourceOut } = target;
  requireInput(Object.keys(target).length === 3 && typeof asset === "string" && typeof sourceIn === "number" &&
    typeof sourceOut === "number", "Expected --target {digest,sourceIn,sourceOut}");
  const ranges = kit.affectedRanges({ state, digest: asset, sourceIn, sourceOut });
  return { ...base, items: ranges.map(range => ({ ...range })) };
}
