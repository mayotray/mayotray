import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { exportCaptions, lowerFFmpeg } from "../src/ffmpeg.js";
import type { FFmpegGraph } from "../src/ffmpeg.js";
import { createVideo, TICKS_PER_SECOND as second } from "../src/index.js";
import type { Edit, Plan, Segment } from "../src/types.js";

const video = createVideo({ wasm: readFileSync(new URL("../dist/wasm/video.wasm", import.meta.url)) });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" } as const;
const digest = `sha256:${"a".repeat(64)}`;
const geometry = {
  width: 48, height: 32, rotation: 90, mirrorX: true, mirrorY: false, sar: { num: 2, den: 3 },
} as const;
const span = 8_820_400;

function compile(): Plan {
  const { state } = video.init({ ctx });
  const edits: Edit[] = [{ op: "addAsset", asset: { digest, duration: 70_560_000, geometry } }];
  for (const track of ["audio", "video"] as const) {
    for (const [start, sourceIn] of [[span, 0], [2 * span, 17_640_400], [0, 38_808_000]] as const) {
      edits.push({ op: "placeClip", clip: {
        id: `${track}-${start}`, digest, track, lane: 1, start, sourceIn, sourceOut: sourceIn + span,
        rate: { num: 1, den: 1 },
      } });
    }
  }
  const applied = video.apply({ state, ctx, baseTx: state.tx, edits });
  return video.compile({
    state: applied.state, profile: { fps: { num: 10, den: 1 }, sampleRate: 44_100, rounding: "nearest" },
  });
}

function render(graph?: FFmpegGraph) {
  const result = spawnSync("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-noautorotate", "-f", "lavfi", "-i",
    "testsrc=size=48x32:rate=10:duration=2[out0];sine=frequency=463:sample_rate=44100:duration=2[out1]",
    ...(graph ? ["-filter_complex", graph.filterComplex] : []),
    "-map", graph?.maps[0] ?? "0:v:0", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    "-map", graph?.maps[1] ?? "0:a:0", "-f", "s16le", "pipe:3",
  ], { stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 5000 });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
  if (result.error) throw result.error;
  expect(result.status, result.stderr.toString()).toBe(0);
  return { rgb: result.stdout, pcm: result.output[3]! };
}

it("renders reordered cuts at absolute rounded boundaries, rotating then mirroring each frame", () => {
  const plan = compile();
  const graph = lowerFFmpeg(plan);
  expect(graph).toEqual(lowerFFmpeg(plan));
  expect(graph.inputs).toEqual([digest]);
  expect(graph.maps).toEqual(["[vout]", "[aout]"]);
  const chains = graph.filterComplex.split(";");
  expect(chains).toHaveLength(8);
  expect(chains[0]).toContain("trim=start_pts=38808000:end_pts=47628400");
  expect(chains[0]).toContain("trim=end_frame=3,transpose=clock,hflip,setsar=sar=3/2:");
  expect(chains[1]).toContain("trim=end_frame=2,transpose=clock,hflip,setsar=sar=3/2:");
  expect(chains[2]).toContain("tpad=stop_mode=clone:stop=-1,trim=end_frame=3");
  expect(chains[3]).toBe("[v0][v1][v2]concat=n=3:v=1:a=0,settb=expr=1/10,setpts=N[vout]");
  expect(chains[4]).toContain("atrim=start_sample=48510:end_sample=59536");
  expect(chains[4]).toContain("atrim=end_sample=11026[a0]");
  expect(chains[5]).toContain("atrim=end_sample=11025[a1]");
  expect(chains[6]).toContain("apad=whole_len=11026,atrim=end_sample=11026[a2]");
  expect(chains[7]).toBe("[a0][a1][a2]concat=n=3:v=0:a=1,asettb=expr=1/44100,asetpts=N[aout]");

  const source = render();
  if (!source) return;
  const output = render(graph)!;
  const expected = Buffer.alloc(8 * 48 * 32 * 3);
  for (const [index, frame] of [11, 12, 13, 0, 1, 6, 7, 7].entries()) {
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 48; x++) {
        const offset = ((frame * 32 + y) * 48 + x) * 3;
        source.rgb.copy(expected, ((index * 48 + x) * 32 + y) * 3, offset, offset + 3);
      }
    }
  }
  expect(output.rgb.length).toBe(expected.length);
  expect(output.rgb.equals(expected)).toBe(true);
  expect(output.pcm.length).toBe(33_077 * 2);
  expect(output.pcm.equals(Buffer.concat([
    source.pcm.subarray(48_510 * 2, 59_536 * 2), source.pcm.subarray(0, 11_025 * 2),
    source.pcm.subarray(22_051 * 2, 33_076 * 2), Buffer.alloc(2),
  ]))).toBe(true);
});

it("assigns one input per digest and maps only present tracks", () => {
  const plan = compile();
  const first = plan.segments[0]!;
  const second = plan.segments[1]!;
  const other = `sha256:${"0".repeat(64)}`;
  const graph = lowerFFmpeg({ ...plan, segments: [first, {
    ...second, clip: { ...second.clip, digest: other },
    geometry: { ...geometry, rotation: 270, mirrorX: false, mirrorY: true },
  }] });
  expect(graph.inputs).toEqual([digest, other]);
  expect(graph.maps).toEqual(["[vout]"]);
  expect(graph.filterComplex).toContain("[1:v:0]");
  expect(graph.filterComplex).toContain("transpose=cclock,vflip");
  const audio = plan.segments[3]!;
  const sourceOut = Number.MAX_SAFE_INTEGER;
  const single = lowerFFmpeg({ ...plan, segments: [{
    ...audio, clip: { ...audio.clip, sourceIn: sourceOut - span, sourceOut },
  }] });
  expect(single.maps).toEqual(["[aout]"]);
  expect(single.filterComplex).toContain("atrim=start_sample=11258999057401:end_sample=11258999068427");
});

it("retimes source cuts before enforcing absolute frame and sample boundaries", () => {
  const display = { ...geometry, rotation: 0, mirrorX: false, sar: { num: 1, den: 1 } } as const;
  const edits: Edit[] = [{ op: "addAsset", asset: { digest, duration: 2 * second, geometry: display } }];
  const sourceIn = second / 5;
  let start = 0;
  for (const [num, den, duration] of [
    [3, 2, second], [1, 2, second], [3, 1, second / 2], [1, 4, second], [1, 1, span],
  ] as const) {
    for (const track of ["video", "audio"] as const) {
      edits.push({ op: "placeClip", clip: {
        id: `${track}-${start}`, digest, track, lane: 0, start, rate: { num, den },
        sourceIn, sourceOut: sourceIn + duration * num / den,
      } });
    }
    start += duration;
  }
  const { state } = video.apply({ ...video.init({ ctx }), baseTx: "0", ctx, edits });
  const plan = video.compile({ state, profile: { fps: { num: 10, den: 1 }, sampleRate: 44_100, rounding: "nearest" } });
  const graph = lowerFFmpeg(plan);
  expect(graph.filterComplex).toContain("trim=start_pts=7056000:end_pts=59976000,setpts=(PTS-STARTPTS)*2/3,fps=");
  expect(graph.filterComplex).toContain("setpts=(PTS-STARTPTS)*4/1,fps=");
  expect(graph.filterComplex).toContain("atempo=2,atempo=1.5,apad=whole_len=22050");
  expect(graph.filterComplex).toContain("atempo=0.5,atempo=0.5,apad=whole_len=44100");
  expect(graph.filterComplex).not.toContain("atempo=1,");
  const source = render();
  if (!source) return;
  const output = render(graph)!;
  const frameBytes = 48 * 32 * 3;
  expect(output.rgb.length).toBe(38 * frameBytes);
  expect(output.pcm.length).toBe(165_376 * 2);
  for (const [frame, original] of [[0, 2], [8, 14], [10, 2], [11, 2], [12, 3], [28, 2], [29, 3]] as const) {
    const pixels = output.rgb.subarray(frame * frameBytes, (frame + 1) * frameBytes);
    expect(pixels.equals(source.rgb.subarray(original * frameBytes, (original + 1) * frameBytes))).toBe(true);
  }
  expect(output.pcm.subarray(3.2 * 44_100 * 2, 3.3 * 44_100 * 2).some(byte => byte !== 0)).toBe(true);
});

it("keeps every tempo stage within [0.5, 2] across the reduced rate domain", () => {
  for (const [num, den] of [[1, 1_000_000], [1, 3], [1001, 1000], [8, 1], [1_000_000, 1]] as const) {
    const { state } = video.apply({ ...video.init({ ctx }), baseTx: "0", ctx, edits: [
      { op: "addAsset", asset: { digest, duration: num * second, geometry } },
      { op: "placeClip", clip: { id: "a", digest, track: "audio", lane: 0, start: 0,
        sourceIn: 0, sourceOut: num * second, rate: { num, den } } },
    ] });
    const plan = video.compile({ state, profile: { fps: { num: 25, den: 1 }, sampleRate: 48_000, rounding: "nearest" } });
    const graph = lowerFFmpeg(plan);
    const factors = Array.from(graph.filterComplex.matchAll(/atempo=([^,]+)/g), match => Number(match[1]));
    expect(factors.length).toBeLessThanOrEqual(20);
    expect(factors.every(f => f >= 0.5 && f <= 2)).toBe(true);
    expect(factors.reduce((a, b) => a * b, 1)).toBe(num / den);
    expect(graph.filterComplex).toContain(`atrim=end_sample=${den * 48_000}`);
  }
});

it("lowers a mixed-rate 100-cut timeline with caption sidecars and no caption-only media inputs", () => {
  const textDigest = `sha256:${"b".repeat(64)}`;
  const edits: Edit[] = [digest, textDigest].map(digest => ({
    op: "addAsset", asset: { digest, duration: 3600 * second, geometry },
  }));
  const textById: Record<string, string> = {};
  let start = 0;
  for (let i = 0; i < 100; i++) {
    const [num, den] = ([[1, 1], [3, 2], [1, 2], [2, 1]] as const)[i % 4]!;
    const duration = (1.5 + i % 7 * 0.5) * second;
    for (const track of ["video", "audio", "caption"] as const) {
      const id = `${track}-${i}`;
      const sourceIn = (i * 2 + 5) * second;
      edits.push({ op: "placeClip", clip: {
        id, digest: track === "caption" ? textDigest : digest, track, lane: 0,
        start, sourceIn, sourceOut: sourceIn + duration * num / den, rate: { num, den },
      } });
      if (track === "caption") textById[id] = `Cue ${i + 1}`;
    }
    start += duration;
  }
  const { state } = video.apply({ ...video.init({ ctx }), baseTx: "0", ctx, edits });
  const plan = video.compile({ state, profile: { fps: { num: 24_000, den: 1001 }, sampleRate: 48_000, rounding: "nearest" } });
  const graph = lowerFFmpeg(plan, { captions: { format: "srt", textById } });
  expect(graph.inputs).toEqual([digest]);
  expect(graph.maps).toEqual(["[vout]", "[aout]"]);
  expect(plan.segments.at(-1)?.end.frame.rounded).toBe(7133);
  expect(plan.segments.at(-1)?.end.sample.rounded).toBe(14_280_000);
  expect(graph.captions).toEqual(exportCaptions(plan, { format: "srt", textById }));
  expect(graph.captions?.[0]?.text).toContain("100\n00:04:55,500 --> 00:04:57,500\nCue 100\n\n");
});

it("refuses unsupported edits and malformed filter parameters instead of dropping them", () => {
  const plan = compile();
  const first = plan.segments[0]!;
  const second = plan.segments[1]!;
  const lower = (...segments: Segment[]) => lowerFFmpeg({ ...plan, segments });
  expect(() => lower()).toThrow(/empty timeline/);
  expect(() => lower(second)).toThrow(/gaps/);
  expect(() => lower(first, { ...second, clip: { ...second.clip, lane: 2 } })).toThrow(/multiple lanes/);
  expect(() => lower(first, { ...second, geometry: { ...geometry, height: 64 } })).toThrow(/dimensions/);
  expect(() => lower({ ...first, clip: { ...first.clip, track: "caption" } })).toThrow(/caption text/);
  expect(() => lower({ ...first, clip: { ...first.clip, rate: { num: 2, den: 1 } } })).toThrow(/invalid cut/);
  for (const [num, den] of [[0, 1], [1, 0], [-1, 2], [2, 2], [1.5, 1], [1_000_001, 1], [1, 1_000_001]] as const) {
    expect(() => lower({ ...first, clip: { ...first.clip, rate: { num, den } } })).toThrow(/invalid playback rate/);
  }
  expect(() => lower({ ...first, clip: { ...first.clip, curves: [{
    property: "opacity", points: [{ at: 0, value: 0, interpolation: "linear" }],
  }] } })).toThrow(/keyframes/);
  expect(() => lower({ ...first, end: { ...first.end, frame: { ...first.end.frame, rounded: 0 } } }))
    .toThrow(/empty or discontinuous frame/);
  expect(() => lower({ ...first, clip: { ...first.clip, sourceIn: "0;null" as never } })).toThrow(/invalid cut/);
  expect(() => lowerFFmpeg({ ...plan, profile: { ...plan.profile, fps: { num: "10;null" as never, den: 1 } } }))
    .toThrow(/invalid ratio/);
});
