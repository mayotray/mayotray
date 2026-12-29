import { createVideo, TICKS_PER_SECOND as second } from "@mayotray/video";
import type { Edit, Profile } from "@mayotray/video";
import { exportCaptions, lowerFFmpeg } from "@mayotray/video/ffmpeg";
import { loadVideoWasm } from "@mayotray/video/node";
import { expect, it } from "vitest";

const video = createVideo({ wasm: loadVideoWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const digest = `sha256:${"a".repeat(64)}`;
const unit = { num: 1, den: 1 };
const geometry = { width: 640, height: 360, rotation: 0, mirrorX: false, mirrorY: false, sar: unit } as const;
const ms = second / 1000;

function cue(id: string, lane: number, start: number, duration: number): Edit {
  return { op: "placeClip", clip: {
    id, digest, track: "caption", lane, start, sourceIn: second, sourceOut: second + duration * 3 / 2,
    rate: { num: 3, den: 2 },
  } };
}

function compile(cues: Edit[], rounding: Profile["rounding"] = "nearest") {
  const { state } = video.apply({ ...video.init({ ctx }), ctx, baseTx: "0", edits: [
    { op: "addAsset", asset: { digest, geometry, duration: 10 * second } }, ...cues,
  ] });
  return video.compile({ state, profile: { fps: { num: 24_000, den: 1001 }, sampleRate: 48_000, rounding } });
}

it("exports deterministic per-lane sidecars using absolute timeline ticks, not source or frame times", () => {
  const plan = compile([
    cue("later", 1, 3600 * second - ms / 2, 113 * ms),
    cue("overlap", 5, ms / 2, second),
    cue("first", 1, ms / 2, 2 * second),
  ]);
  const textById = { first: "Café & tea\r\n👋", later: "Later", overlap: "Overlapping lane" };
  const captions = { format: "srt", textById } as const;
  const files = exportCaptions(plan, captions);
  expect(files).toEqual([
    { lane: 1, format: "srt", text:
      "1\n00:00:00,001 --> 00:00:02,001\nCafé & tea\n👋\n\n2\n01:00:00,000 --> 01:00:00,113\nLater\n\n" },
    { lane: 5, format: "srt", text: "1\n00:00:00,001 --> 00:00:01,001\nOverlapping lane\n\n" },
  ]);
  expect(lowerFFmpeg(plan, { captions })).toEqual({ inputs: [], filterComplex: "", maps: [], captions: files });
  expect(exportCaptions(plan, { format: "webvtt", textById: { ...textById, overlap: "<next> -->" } })).toEqual([
    { lane: 1, format: "webvtt", text:
      "WEBVTT\n\n00:00:00.001 --> 00:00:02.001\nCafé &amp; tea\n👋\n\n01:00:00.000 --> 01:00:00.113\nLater\n\n" },
    { lane: 5, format: "webvtt", text: "WEBVTT\n\n00:00:00.001 --> 00:00:01.001\n&lt;next&gt; --&gt;\n\n" },
  ]);
});

it("uses the profile rounding policy once per shared boundary", () => {
  const cues = [cue("a", 0, 0, ms + 2), cue("b", 0, ms + 2, 2 * ms - 2)];
  const options = { format: "webvtt", textById: { a: "a", b: "b" } } as const;
  for (const policy of ["floor", "nearest", "ceil"] as const) {
    const end = policy === "ceil" ? "002" : "001";
    expect(exportCaptions(compile(cues, policy), options)[0]?.text).toContain(
      `00:00:00.000 --> 00:00:00.${end}\na\n\n00:00:00.${end} --> 00:00:00.003\nb`,
    );
  }
});

it("refuses ambiguous text, missing captions, unsupported animation and sub-millisecond collapse", () => {
  const first = cue("a", 0, 0, second);
  const plan = compile([first]);
  const options = { format: "srt", textById: { a: "ok" } } as const;
  for (const text of ["", "\ntext", "a\r\n \r\nb", "a\0b", "\ud800", "a --> b", "é".repeat(2049)]) {
    expect(() => exportCaptions(plan, { format: "srt", textById: { a: text } })).toThrow(RangeError);
  }
  expect(() => exportCaptions(compile([cue("toString", 0, 0, second)]), options)).toThrow(/caption text/);
  expect(() => exportCaptions(plan, { ...options, format: "bad" as never })).toThrow(/caption format/);
  expect(() => exportCaptions(compile([cue("a", 0, 0, 2)]), options)).toThrow(/millisecond/);
  const animated = compile([first, { op: "setKeyframes", id: "a", curves: [
    { property: "opacity", points: [{ at: 0, interpolation: "step", value: 1000 }] },
  ] }]);
  expect(() => exportCaptions(animated, options)).toThrow(/keyframes/);
});
