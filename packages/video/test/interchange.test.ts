import { HostError } from "@mayotray/host";
import { createVideo, renderCacheKey, TICKS_PER_SECOND as second, type Profile, type Snapshot } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";
import { exportEdl, importEdl, VideoInterchangeError as EdlError } from "@mayotray/video/edl";
import { exportFcpxml, importFcpxml, VideoInterchangeError as FcpxmlError } from "@mayotray/video/fcpxml";
import { exportOtio, importOtio, VideoInterchangeError, type VideoInterchangeErrorCode } from "@mayotray/video/otio";
import { expect, it, vi } from "vitest";

const video = createVideo({ wasm: loadVideoWasm() });
const ctx = { clockMs: "-10", seed: "2", timeZone: "UTC", tzVersion: "2026e" };
const rate = { num: 1, den: 1 };
const geometry = { width: 1280, height: 720, rotation: 90, mirrorX: true, mirrorY: false, sar: { num: 8, den: 9 } } as const;
const digest = `sha256:${"a".repeat(64)}`, spare = `sha256:${"b".repeat(64)}`;
const label = `Q4 <café> & "growth"\r\n\t'✓'`;
const df: Profile = { fps: { num: 30000, den: 1001 }, sampleRate: 48000, rounding: "nearest" };
const frame = 1_177_176;
const codecs = [[exportOtio, importOtio], [exportFcpxml, importFcpxml], [exportEdl, importEdl]] as const;

function expectRefusal(action: () => unknown, code: VideoInterchangeErrorCode, reason: string) {
  let error: unknown;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(VideoInterchangeError);
  expect(error).toBeInstanceOf(HostError);
  expect(error).toMatchObject({ name: "VideoInterchangeError", code, details: { reason },
    message: expect.stringContaining(reason) });
}

function fixture(unit: number) {
  const base = { digest, start: unit, sourceIn: unit, sourceOut: 8 * unit, rate, lane: 0 };
  return video.apply({
    ...video.init({ ctx }), baseTx: "0", ctx, edits: [
      { op: "addAsset", asset: { digest, geometry, duration: 100 * unit } },
      { op: "addAsset", asset: { digest: spare, geometry, duration: second } },
      { op: "placeClip", clip: { ...base, id: "z", track: "video" } },
      { op: "placeClip", clip: { ...base, id: "a", track: "video", start: 11 * unit } },
      { op: "placeClip", clip: { ...base, id: "top", track: "video", lane: 255 } },
      { op: "placeClip", clip: { ...base, id: "voice", track: "audio", lane: 1 } },
      { op: "placeClip", clip: { ...base, id: "sub", track: "caption", lane: 255 } },
      { op: "addMarker", marker: { id: "caption", lock: "timeline", digest: "", at: 1, label } },
      { op: "addMarker", marker: { id: "source", lock: "source", digest, at: unit + 1, label: "source" } },
      { op: "addMarker", marker: { id: "unused", lock: "source", digest: spare, at: 0, label: "" } },
    ],
  }).state;
}

it.each([[24000, 1001], [30000, 1001], [24, 1], [25, 1], [30, 1], [60, 1]])(
  "restores complete snapshots and plan keys at %i/%i fps", async (num, den) => {
    const profile = { ...df, fps: { num, den } };
    const state = fixture(second * den / num);
    const key = await renderCacheKey(video.compile({ state, profile }));
    for (const [encode, decode] of codecs) {
      const text = encode(state, profile);
      const restored = decode(text);
      expect(restored).toEqual(state);
      expect(encode(restored, profile)).toBe(text);
      expect(await renderCacheKey(video.compile({ state: restored, profile }))).toBe(key);
    }
  },
);

it("preserves subframes, retimes, offsets and keyframes without rounding through a floating clock", () => {
  const state = fixture(999);
  const { state: animated } = video.apply({ state, ctx, baseTx: state.tx, edits: [
    { op: "placeClip", clip: { id: "warp", track: "audio", lane: 0, start: 1, digest,
      sourceIn: 17, sourceOut: 3020, rate: { num: 3, den: 2 } } },
    { op: "setKeyframes", id: "warp", curves: [{ property: "gain", points: [
      { at: 2000, value: 3000, interpolation: "easeOut" },
    ] }] },
    { op: "split", id: "warp", rightId: "right", at: 401 },
  ] });
  expect(importOtio(exportOtio(animated, df))).toEqual(animated);
  expect(importFcpxml(exportFcpxml(animated, df))).toEqual(animated);
  expect(() => exportEdl(animated)).toThrow();
  expect(() => exportEdl(state)).toThrow(/inexact/);
  const empty = video.init({ ctx }).state;
  for (const [encode, decode] of codecs) expect(decode(encode(empty))).toEqual(empty);
});

it("reads actual OTIO ranges, rejects unsupported schemas, duplicate fields, overlaps and inconsistent references", () => {
  const state = fixture(frame);
  const text = exportOtio(state, df);
  const doc = JSON.parse(text);
  const track = doc.tracks.children[0];
  expect(track.children.map((c: { OTIO_SCHEMA: string }) => c.OTIO_SCHEMA)).toEqual(["Gap.1", "Clip.1", "Gap.1", "Clip.1"]);
  track.children[0].source_range.duration.value = 2;
  expect(importOtio(JSON.stringify(doc)).clips.find(c => c.id === "z")!.start).toBe(2 * frame);
  track.children[1].media_reference.available_range.duration.value = 99;
  expect(() => importOtio(JSON.stringify(doc))).toThrow(/conflicting/);
  for (const bad of [text.replace("Clip.1", "Transition.1"), text.replace("{", '{"name":0,'),
    text.replace('"rate":29.', '"rate":30.'), text.replace('"value":1}', '"value":1.1}')]) {
    expect(() => importOtio(bad)).toThrow();
  }
});

it("places CMX comments after events and takes source positions from the actual cut lines", () => {
  const state = fixture(second / 24);
  const text = exportEdl(state);
  expect(text).toMatch(/^TITLE: mayotray.video\nFCM: NON-DROP FRAME\n\n001\s+AX\s+V\s+C\s+/);
  expect(text).toMatch(/\n004\s+AX\s+A\s+C\s+/);
  const changed = text.replace("00:00:00:01 00:00:00:08", "00:00:00:03 00:00:00:10");
  expect(importEdl(changed).clips.find(c => c.id === "z")!.sourceIn).toBe(second / 8);
});

it("escapes XML, reads asset-clip source edits and rejects invalid times, external entities and extra content", () => {
  const text = exportFcpxml(fixture(1_471_470), { ...df, fps: { num: 24000, den: 1001 } });
  expect(text).toContain('frameDuration="1001/24000s"');
  expect(text).toContain("&lt;café&gt; &amp; &quot;growth&quot;&#13;&#10;&#9;&apos;✓&apos;");
  const change = text.replace('start="1001/24000s"', 'start="0s"');
  expect(importFcpxml(change).clips.find(c => c.id === "z")!.sourceIn).toBe(0);
  for (const bad of [text.replace("<fcpxml", '<!DOCTYPE fcpxml SYSTEM "file:///untrusted"><fcpxml'),
    text.replace("&amp;", "&external;"), text.replace("&lt;", "&#0;"), text.replace('ref="r1"', 'ref="missing"'),
    text.replace('offset="1001/24000s"', 'offset="1/13s"'), text.replace("<gap ", '<gap start="0s" '),
    text.replace("</spine>", "<transition/></spine>"), text + "<fcpxml/>"]) expect(() => importFcpxml(bad)).toThrow();
});

it("skips exactly two labels at non-tenth minutes, including boundaries near 24 hours", () => {
  const base = fixture(frame);
  const cut = (i: number): Snapshot => ({
    ...base, markers: [], clips: [{ ...base.clips[0]!, start: i * frame, sourceIn: 0, sourceOut: frame }],
  });
  for (const [i, label] of [[1799, "00:00:59;29 00:01:00;02"], [3597, "00:01:59;29 00:02:00;02"],
    [17981, "00:09:59;29 00:10:00;00"], [107891, "00:59:59;29 01:00:00;00"],
    [2589406, "23:59:59;28 23:59:59;29"]] as const) {
    const text = exportEdl(cut(i), df);
    expect(text).toContain(label);
    expect(importEdl(text.replaceAll("\n", "\r\n"))).toEqual(cut(i));
  }
  const text = exportEdl(cut(1800), df);
  for (const bad of ["00:01:00;00", "00:01:00;01", "00:01:00;30", "00:01:00:02", "00:01:00;04"]) {
    expect(() => importEdl(text.replace("00:01:00;02", bad))).toThrow();
  }
  expect(() => exportEdl(cut(2589407), df)).toThrow(/wrap/);
  expect(exportEdl(cut(1800), df, { dropFrame: false })).toContain("00:01:00:00");
  expect(() => exportEdl(cut(0), undefined, { dropFrame: true })).toThrow(/drop frame/);
  expect(() => importEdl(text.replace(" V ", " X "))).toThrow();
  expect(() => importEdl(text.replace(" C ", " D "))).toThrow();
});

it("refuses invalid snapshots and oversized input on all paths", () => {
  const state = fixture(frame);
  const c = state.clips[0]!;
  for (const [encode, decode] of codecs) {
    expect(() => encode({ ...state, clips: [c, { ...c, id: "b" }] }, df)).toThrow(/overlap/);
    expect(() => encode({ ...state, assets: [] }, df)).toThrow(/source bounds/);
    expect(() => encode({ ...state, clips: [{ ...c, sourceOut: 101 * frame }] }, df)).toThrow(/source bounds/);
    expectRefusal(() => decode(" ".repeat(8 * 1024 * 1024 + 1)), "LimitExceeded", "expected up to 8 MiB of UTF-8");
  }
});

it("shares a typed refusal across subpaths and handles invalid runtime export inputs", () => {
  expect(FcpxmlError).toBe(VideoInterchangeError);
  expect(EdlError).toBe(VideoInterchangeError);
  const state = fixture(second / 24);
  const empty = video.init({ ctx }).state;
  for (const [encode] of codecs) {
    expectRefusal(() => encode(null!), "InvalidDocument", "snapshot");
    expectRefusal(() => encode(empty, null!), "InvalidDocument", "render profile");
    expectRefusal(() => encode({ ...state, clips: new Array(1) }), "InvalidDocument", "snapshot");
    expectRefusal(() => encode({ ...state, markers: [{ ...state.markers[0]!, label: "\ud800" }] }),
      "InvalidDocument", "snapshot");
  }
  expectRefusal(() => exportEdl(empty, undefined, null!), "InvalidDocument", "EDL options");
  expectRefusal(() => exportEdl(empty, undefined, { dropFrame: null! }), "InvalidDocument", "EDL dropFrame option");
  expectRefusal(() => exportFcpxml({ ...state, markers: [{ ...state.markers[0]!, label: "\x01" }] }),
    "InvalidXml", "XML character");
});

it("allows OTIO whitespace, fractional rates and escaped strings, but refuses malformed JSON and duplicate keys", () => {
  const base = fixture(frame);
  const state = { ...base, markers: [{ ...base.markers[0]!, label: "[{".repeat(40) + '\\"' + "}]".repeat(40) + "\\" }] };
  const text = exportOtio(state, df);
  const pretty = JSON.stringify(JSON.parse(text), null, 2).replace('"name":', '"\\u006eame" :');
  expect(importOtio(pretty)).toEqual(state);
  expectRefusal(() => importOtio("{"), "InvalidJson", "malformed OTIO JSON");
  expectRefusal(() => importOtio(text.replace("{", '{"\\u006eame":0,')), "InvalidJson", "duplicate JSON field");
  expectRefusal(() => importOtio(text.replace('"global_start_time":', '"missing":')), "InvalidDocument", "Timeline.1");
});

it("refuses OTIO nesting above 32 containers before native JSON parsing", () => {
  const depth32 = '{"k":['.repeat(16) + "0" + "]}".repeat(16);
  expectRefusal(() => importOtio(depth32), "InvalidDocument", "Timeline.1");
  const deep = "[".repeat(100_000) + "0" + "]".repeat(100_000);
  const parse = vi.spyOn(JSON, "parse");
  try {
    for (const input of [`[${depth32}]`, deep]) {
      expectRefusal(() => importOtio(input), "LimitExceeded", "OTIO nesting exceeds 32");
    }
    expect(parse).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
  }
});

it("refuses malformed, noncanonical and over-deep embedded JSON in FCPXML and EDL", () => {
  const state = fixture(second / 24);
  const xml = exportFcpxml(state);
  const metadata = /(<md key="dev\.mayotray\.video" value=")([^"]*)/;
  const withXmlMetadata = (value: string) => xml.replace(metadata, (_match, start: string) => start + value);
  const deep = "[".repeat(33) + "0" + "]".repeat(33);
  for (const value of ["{", " " + metadata.exec(xml)![2]]) {
    expectRefusal(() => importFcpxml(withXmlMetadata(value)), "InvalidJson", "FCPXML metadata: expected canonical JSON");
  }
  expectRefusal(() => importFcpxml(withXmlMetadata("[]")), "InvalidDocument", "FCPXML asset");
  expectRefusal(() => importFcpxml(withXmlMetadata(deep)), "LimitExceeded", "FCPXML metadata JSON nesting exceeds 32");

  const lines = exportEdl(state).split("\n");
  for (const [prefix, field] of [
    ["* MAYOTRAY: ", "EDL metadata"], ["* ASSET: ", "EDL asset"], ["* MARKER: ", "EDL marker"],
    ["* CAPTION: ", "EDL caption"], ["* COMMENT: ", "EDL clip metadata"],
  ] as const) {
    const index = lines.findIndex(line => line.startsWith(prefix));
    expect(index).toBeGreaterThanOrEqual(0);
    const withEdlMetadata = (value: string) => lines.with(index, prefix + value).join("\n");
    for (const value of ["{", " " + lines[index]!.slice(prefix.length)]) {
      expectRefusal(() => importEdl(withEdlMetadata(value)), "InvalidJson", `${field}: expected canonical JSON`);
    }
    expectRefusal(() => importEdl(withEdlMetadata(deep)), "LimitExceeded", `${field} JSON nesting exceeds 32`);
  }
});

it("checks numeric XML references against XML 1.0 before converting them to characters", () => {
  const text = exportFcpxml(fixture(second / 24));
  const convert = vi.spyOn(String, "fromCodePoint");
  try {
    for (const reference of ["&#9999999;", "&#1114112;", "&#x110000;", "&#55296;", "&#xDFFF;",
      "&#0;", "&#x1F;", "&#xFFFE;", "&#xFFFF;"]) {
      expectRefusal(() => importFcpxml(text.replace("&lt;", reference)), "InvalidXml", "XML character reference");
    }
    expect(convert).not.toHaveBeenCalled();
  } finally {
    convert.mockRestore();
  }
  const restored = importFcpxml(text.replace("&lt;", "&#128512;&#x10FFFF;"));
  expect(restored.markers.find(m => m.id === "caption")?.label).toBe(label.replace("<", "\u{1f600}\u{10ffff}"));
});
