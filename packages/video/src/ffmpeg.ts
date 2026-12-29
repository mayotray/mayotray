import type { Geometry, Plan, Rate, Segment } from "./types.js";

export type FFmpegGraph = {
  inputs: readonly string[];
  filterComplex: string;
  maps: readonly string[];
};

function requirePlan(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new RangeError(`Unsupported FFmpeg plan: ${reason}`);
}

function integer(n: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

function rate({ num, den }: Rate) {
  requirePlan(integer(num, 1, 1_000_000) && integer(den, 1, 1_000_000), "invalid ratio");
  return `${num}/${den}`;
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

export function lowerFFmpeg({ v, ticksPerSecond, profile, segments }: Plan): FFmpegGraph {
  requirePlan(v === 1 && ticksPerSecond === 35_280_000, "unknown plan version or time base");
  requirePlan(segments.length > 0, "empty timeline");
  const { fps, sampleRate } = profile;
  const frameRate = rate(fps);
  requirePlan(integer(sampleRate, 1, 1_000_000), "invalid sample rate");

  const inputs = new Map<string, number>();
  const tracks: Record<"video" | "audio", Segment[]> = { video: [], audio: [] };
  for (const segment of segments) {
    const { track, digest, curves, rate } = segment.clip;
    requirePlan(track === "video" || track === "audio", "only video and audio tracks");
    requirePlan(typeof digest === "string" && /^sha256:[a-f0-9]{64}$/.test(digest), "invalid digest");
    requirePlan(curves.length === 0, "keyframes");
    requirePlan(rate.num === 1 && rate.den === 1, "non-unit playback rate");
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
      const { digest, sourceIn, sourceOut } = clip;
      requirePlan(clip.lane === cuts[0]!.clip.lane, "multiple lanes on a track");
      requirePlan(clip.start === tick && start.tick === tick, "gaps or overlaps");
      requirePlan(integer(sourceIn) && integer(sourceOut, sourceIn + 1) &&
        integer(end.tick, tick + 1) && end.tick - tick === sourceOut - sourceIn, "invalid cut");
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
          `trim=start_pts=${sourceIn}:end_pts=${sourceOut}`, "setpts=PTS-STARTPTS",
          `fps=fps=${frameRate}:eof_action=pass`, "tpad=stop_mode=clone:stop=-1", `trim=end_frame=${length}`,
          ...transform.filters,
        );
      } else {
        const first = sampleAt(sourceIn, sampleRate, ticksPerSecond);
        const last = sampleAt(sourceOut, sampleRate, ticksPerSecond);
        filters.push(
          `aresample=${sampleRate}`, `atrim=start_sample=${first}:end_sample=${last}`, "asetpts=N/SR/TB",
          `apad=whole_len=${length}`, `atrim=end_sample=${length}`,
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
  return { inputs: [...inputs.keys()], filterComplex: chains.join(";"), maps };
}
