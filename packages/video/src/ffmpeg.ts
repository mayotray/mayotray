import { exportCaptions } from "./captions.js";
import type { CaptionFile, CaptionOptions } from "./captions.js";
import { matchesDuration, rate as validRate } from "./protocol.js";
import { TICKS_PER_SECOND } from "./types.js";
import type { Geometry, Plan, Rate, Segment } from "./types.js";

export { exportCaptions };
export type { CaptionFile, CaptionOptions };

export type FFmpegGraph = {
  inputs: readonly string[];
  filterComplex: string;
  maps: readonly string[];
  captions?: readonly CaptionFile[];
};

function requirePlan(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new RangeError(`Unsupported FFmpeg plan: ${reason}`);
}

function integer(n: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

function rate(value: Rate) {
  requirePlan(validRate(value), "invalid ratio");
  return `${value.num}/${value.den}`;
}

function tempo({ num, den }: Rate) {
  const filters: string[] = [];
  let factor = num / den;
  while (factor > 2) {
    filters.push("atempo=2");
    factor /= 2;
  }
  while (factor < 0.5) {
    filters.push("atempo=0.5");
    factor *= 2;
  }
  if (factor !== 1) filters.push(`atempo=${factor}`);
  return filters;
}

function display({ width, height, rotation, mirrorX, mirrorY, sar }: Geometry) {
  requirePlan(integer(width, 1, 65535) && integer(height, 1, 65535) &&
    typeof mirrorX === "boolean" && typeof mirrorY === "boolean", "invalid geometry");
  const filters: string[] = [];
  switch (rotation) {
    case 0: break;
    case 90: filters.push("transpose=clock"); break;
    case 180: filters.push("hflip", "vflip"); break;
    case 270: filters.push("transpose=cclock"); break;
    default: throw new RangeError("Unsupported FFmpeg plan: invalid rotation");
  }
  if (mirrorX) filters.push("hflip");
  if (mirrorY) filters.push("vflip");
  const swap = rotation === 90 || rotation === 270;
  const aspect = rate(swap ? { num: sar.den, den: sar.num } : sar);
  filters.push(`setsar=sar=${aspect}:max=1000000`);
  return { filters, shape: `${swap ? height : width}x${swap ? width : height}:${aspect}` };
}

function sampleAt(tick: number, sampleRate: number, ticksPerSecond: number) {
  const divisor = BigInt(ticksPerSecond);
  return (BigInt(tick) * BigInt(sampleRate) + divisor - 1n) / divisor;
}

export function lowerFFmpeg(plan: Plan, options: { captions?: CaptionOptions } = {}): FFmpegGraph {
  const { v, ticksPerSecond, profile, segments } = plan;
  requirePlan(v === 1 && ticksPerSecond === TICKS_PER_SECOND, "unknown plan version or time base");
  requirePlan(segments.length > 0, "empty timeline");
  const { fps, sampleRate } = profile;
  const frameRate = rate(fps);
  requirePlan(integer(sampleRate, 1, 1_000_000), "invalid sample rate");

  const inputs = new Map<string, number>();
  const tracks: Record<"video" | "audio", Segment[]> = { video: [], audio: [] };
  for (const segment of segments) {
    const { track, digest, curves, rate } = segment.clip;
    if (track === "caption") {
      requirePlan(!!options.captions, "caption text required");
      continue;
    }
    requirePlan(track === "video" || track === "audio", "only video and audio tracks");
    requirePlan(typeof digest === "string" && /^sha256:[a-f0-9]{64}$/.test(digest), "invalid digest");
    requirePlan(curves.length === 0, "keyframes");
    requirePlan(validRate(rate), "invalid playback rate");
    if (!inputs.has(digest)) inputs.set(digest, inputs.size);
    tracks[track].push(segment);
  }

  const chains: string[] = [];
  const maps: string[] = [];
  for (const track of ["video", "audio"] as const) {
    const cuts = tracks[track];
    if (!cuts.length) continue;
    const video = track === "video";
    const stream = video ? "v" : "a";
    const unit = video ? "frame" : "sample";
    const labels: string[] = [];
    let shape: string | undefined;
    let tick = 0;
    let position = 0;
    for (const { clip, geometry, start, end } of cuts) {
      const { digest, sourceIn, sourceOut, rate } = clip;
      requirePlan(clip.lane === cuts[0]!.clip.lane, "multiple lanes on a track");
      requirePlan(clip.start === tick && start.tick === tick, "gaps or overlaps");
      requirePlan(integer(sourceIn) && integer(sourceOut, sourceIn + 1) &&
        integer(end.tick, tick + 1) && matchesDuration(clip, end.tick), "invalid cut");
      requirePlan(start[unit].rounded === position && integer(end[unit].rounded, position + 1),
        `empty or discontinuous ${unit} range`);
      const length = end[unit].rounded - position;
      const filters: string[] = [];
      if (video) {
        const transform = display(geometry);
        shape ??= transform.shape;
        requirePlan(shape === transform.shape, "incompatible output dimensions or sample aspect ratios");
        filters.push(
          "setpts=PTS-STARTPTS", `settb=expr=1/${ticksPerSecond}`,
          `trim=start_pts=${sourceIn}:end_pts=${sourceOut}`,
          rate.num === rate.den ? "setpts=PTS-STARTPTS" : `setpts=(PTS-STARTPTS)*${rate.den}/${rate.num}`,
          `fps=fps=${frameRate}:eof_action=pass`, "tpad=stop_mode=clone:stop=-1", `trim=end_frame=${length}`,
          ...transform.filters,
        );
      } else {
        const first = sampleAt(sourceIn, sampleRate, ticksPerSecond);
        const last = sampleAt(sourceOut, sampleRate, ticksPerSecond);
        filters.push(
          `aresample=${sampleRate}`, `atrim=start_sample=${first}:end_sample=${last}`, "asetpts=N/SR/TB",
          ...tempo(rate), `apad=whole_len=${length}`, `atrim=end_sample=${length}`,
        );
      }
      const label = `[${stream}${labels.length}]`;
      chains.push(`[${inputs.get(digest)}:${stream}:0]${filters.join(",")}${label}`);
      labels.push(label);
      tick = end.tick;
      position = end[unit].rounded;
    }
    const output = `[${stream}out]`;
    const concat = `concat=n=${cuts.length}:${video ? "v=1:a=0" : "v=0:a=1"}`;
    const clock = video ? `settb=expr=${fps.den}/${fps.num},setpts=N` : `asettb=expr=1/${sampleRate},asetpts=N`;
    chains.push(`${labels.join("")}${concat},${clock}${output}`);
    maps.push(output);
  }
  const graph: FFmpegGraph = { inputs: [...inputs.keys()], filterComplex: chains.join(";"), maps };
  if (options.captions) graph.captions = exportCaptions(plan, options.captions);
  return graph;
}
