import { canonical } from "@mayotray/host";
import { assemble, bounded, defaultProfile, duration, exact, header, prepare, readCanonical, readHeader, requireValue, ticks } from "./interchange.js";
import { fields, marker, rate } from "./protocol.js";
import type { Asset, Clip, Geometry, Marker, Profile, Snapshot } from "./types.js";
import { escape, reader } from "./xml.js";

export { VideoInterchangeError, type VideoInterchangeErrorCode } from "./interchange.js";

function seconds(at: number) {
  let a = BigInt(at), b = ticks;
  while (b) [a, b] = [b, a % b];
  return a === ticks ? `${BigInt(at) / a}s` : `${BigInt(at) / a}/${ticks / a}s`;
}

function readTime(text: string) {
  const match = /^(\d{1,19})(?:\/(\d{1,10}))?s$/.exec(text);
  requireValue(match, "FCPXML seconds");
  const n = BigInt(match[1]!), d = BigInt(match[2] ?? 1);
  requireValue(n <= 0x7fffffffffffffffn && d <= 0xffffffffn, "FCPXML rational bounds");
  return exact(n * ticks, d);
}

function metadata(data: unknown) {
  return `<metadata><md key="dev.mayotray.video" value="${escape(canonical(data))}"/></metadata>`;
}

function readMetadata(xml: ReturnType<typeof reader>) {
  xml.tag("metadata", false);
  const { key, value } = xml.tag("md", true, "key", "value");
  requireValue(key === "dev.mayotray.video", "FCPXML metadata");
  xml.close("metadata");
  return readCanonical(value, "FCPXML metadata");
}

function point(m: Marker) {
  return `<marker start="${seconds(m.at)}" value="${escape(m.label)}" note="${m.id}"/>`;
}

function format(id: string, frame: string, { width, height, sar }: Pick<Geometry, "width" | "height" | "sar">) {
  return `<format id="${id}" frameDuration="${frame}" width="${width}" height="${height}" paspH="${sar.num}" paspV="${sar.den}"/>`;
}

export function exportFcpxml(state: Snapshot, profile: Profile = defaultProfile): string {
  const { cuts, length, timeline, attached, detached } = prepare(state);
  const info = header(state, profile);
  const frame = `${info.fps.den}/${info.fps.num}s`;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<fcpxml version="1.11">', "<resources>"];
  const refs = new Map<string, string>();
  if (!state.assets.length) lines.push(format("f1", frame, { width: 1920, height: 1080, sar: { num: 1, den: 1 } }));
  for (const [i, { digest, duration, geometry }] of state.assets.entries()) {
    const id = `r${i + 1}`, fmt = `f${i + 1}`;
    refs.set(digest, id);
    const { rotation, mirrorX, mirrorY } = geometry;
    lines.push(format(fmt, frame, geometry),
      `<asset id="${id}" name="${digest}" format="${fmt}" start="0s" duration="${seconds(duration)}">`,
      `<media-rep kind="original-media" src="${digest}"/>`, metadata({ rotation, mirrorX, mirrorY }), "</asset>");
  }
  const end = seconds(length);
  lines.push("</resources>", '<library><event name="mayotray.video"><project name="Timeline">',
    `<sequence format="f1" duration="${end}">`, "<spine>", `<gap offset="0s" start="0s" duration="${end}">`);
  for (const c of cuts) {
    const audio = c.track === "audio", caption = c.track === "caption";
    const lane = audio ? -1 - c.lane : c.lane + (caption ? 257 : 1);
    const retimed = c.rate.num !== c.rate.den;
    const span = seconds(duration(c));
    lines.push(`<asset-clip ref="${refs.get(c.digest)}" name="${c.id}" lane="${lane}" offset="${seconds(c.start)}" ` +
      `start="${retimed ? "0s" : seconds(c.sourceIn)}" duration="${span}" srcEnable="${audio ? "audio" : "video"}" enabled="${caption ? 0 : 1}">`);
    const markers = attached.get(c.id) ?? [];
    if (retimed) {
      lines.push(`<timeMap><timept time="0s" value="${seconds(c.sourceIn)}" interp="linear"/>` +
        `<timept time="${span}" value="${seconds(c.sourceOut)}" interp="linear"/></timeMap>`);
      detached.push(...markers);
    } else lines.push(...markers.map(point));
    lines.push(metadata({ rate: c.rate, offset: c.offset, curves: c.curves }), "</asset-clip>");
  }
  lines.push(...timeline.map(point), "</gap>", "</spine>", metadata({ header: info, detached }),
    "</sequence></project></event></library>", "</fcpxml>");
  return bounded(lines.join("\n") + "\n");
}

function integer(text: string) {
  requireValue(/^-?[1-9]\d{0,6}$/.test(text), "FCPXML integer");
  return Number(text);
}

function readMarkers(xml: ReturnType<typeof reader>, digest = ""): Marker[] {
  const markers: Marker[] = [];
  while (xml.has("marker")) {
    const m = xml.tag("marker", true, "start", "value", "note");
    markers.push({ id: m.note, at: readTime(m.start), label: m.value, lock: digest ? "source" : "timeline", digest });
    requireValue(markers.length <= 1024, "marker limit");
  }
  return markers;
}

export function importFcpxml(text: string): Snapshot {
  const xml = reader(text);
  requireValue(xml.tag("fcpxml", false, "version").version === "1.11", "FCPXML version");
  xml.tag("resources", false);
  const refs = new Map<string, Asset>();
  let frame: string | undefined;
  while (xml.has("format")) {
    const fmt = xml.tag("format", true, "id", "frameDuration", "width", "height", "paspH", "paspV");
    frame ??= fmt.frameDuration;
    requireValue(fmt.id === `f${refs.size + 1}` && fmt.frameDuration === frame, "FCPXML format");
    const width = integer(fmt.width), height = integer(fmt.height);
    const sar = { num: integer(fmt.paspH), den: integer(fmt.paspV) };
    if (refs.size === 0 && !xml.has("asset")) {
      requireValue(width === 1920 && height === 1080 && sar.num === 1 && sar.den === 1, "empty format");
      break;
    }
    const a = xml.tag("asset", false, "id", "name", "format", "start", "duration");
    const rep = xml.tag("media-rep", true, "kind", "src");
    const data = readMetadata(xml);
    requireValue(a.format === fmt.id && a.id === `r${refs.size + 1}` && !readTime(a.start) &&
      rep.kind === "original-media" && rep.src === a.name && fields(data, "rotation", "mirrorX", "mirrorY") &&
      refs.size < 1024, "FCPXML asset");
    const geometry = { ...data, width, height, sar } as Geometry;
    refs.set(a.id, { digest: a.name, duration: readTime(a.duration), geometry });
    xml.close("asset");
  }
  xml.close("resources");
  xml.tag("library", false);
  requireValue(xml.tag("event", false, "name").name === "mayotray.video" &&
    xml.tag("project", false, "name").name === "Timeline", "FCPXML project");
  const sequence = xml.tag("sequence", false, "format", "duration");
  xml.tag("spine", false);
  const gap = xml.tag("gap", false, "offset", "start", "duration");
  const length = readTime(sequence.duration);
  requireValue(sequence.format === "f1" && !readTime(gap.offset) && !readTime(gap.start) &&
    readTime(gap.duration) === length, "FCPXML spine");
  const clips: Clip[] = [], markers: Marker[] = [];
  let end = 0;
  while (xml.has("asset-clip")) {
    const c = xml.tag("asset-clip", false, "ref", "name", "lane", "offset", "start", "duration", "srcEnable", "enabled");
    const a = refs.get(c.ref);
    const lane = integer(c.lane);
    const track = lane < 0 ? "audio" : lane > 256 ? "caption" : "video";
    requireValue(a && c.srcEnable === (track === "audio" ? "audio" : "video") &&
      c.enabled === (track === "caption" ? "0" : "1") && clips.length < 1024, "FCPXML clip");
    const start = readTime(c.offset), span = readTime(c.duration);
    let sourceIn = readTime(c.start), sourceOut = sourceIn + span;
    const retimed = xml.has("timeMap");
    if (retimed) {
      xml.tag("timeMap", false);
      const first = xml.tag("timept", true, "time", "value", "interp");
      const last = xml.tag("timept", true, "time", "value", "interp");
      requireValue(!sourceIn && !readTime(first.time) && readTime(last.time) === span &&
        first.interp === "linear" && last.interp === "linear", "FCPXML time map");
      sourceIn = readTime(first.value);
      sourceOut = readTime(last.value);
      xml.close("timeMap");
    } else {
      const attached = readMarkers(xml, a.digest);
      requireValue(attached.every(m => sourceIn <= m.at && m.at < sourceOut), "FCPXML marker placement");
      markers.push(...attached);
    }
    const data = readMetadata(xml);
    requireValue(fields(data, "rate", "offset", "curves") && rate(data.rate) && Array.isArray(data.curves) &&
      typeof data.offset === "number" && retimed === (data.rate.num !== data.rate.den), "FCPXML clip metadata");
    const clip: Clip = { id: c.name, digest: a.digest, start, sourceIn, sourceOut, track,
      lane: Math.abs(lane) - (track === "caption" ? 257 : 1), rate: data.rate, curves: data.curves, offset: data.offset };
    requireValue(duration(clip) === span, "FCPXML duration");
    clips.push(clip);
    end = Math.max(end, start + span);
    xml.close("asset-clip");
  }
  markers.push(...readMarkers(xml));
  xml.close("gap");
  xml.close("spine");
  const data = readMetadata(xml);
  requireValue(fields(data, "header", "detached") && Array.isArray(data.detached) &&
    data.detached.every(m => marker(m) && m.lock === "source"), "FCPXML sequence metadata");
  const info = readHeader(data.header);
  requireValue(frame === `${info.fps.den}/${info.fps.num}s` && end === length, "FCPXML sequence timing");
  for (const name of ["sequence", "project", "event", "library", "fcpxml"]) xml.close(name);
  xml.done();
  return assemble(info, [...refs.values()], clips, markers.concat(data.detached));
}
