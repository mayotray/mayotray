import { canonical } from "@mayotray/host";
import { assemble, bounded, defaultProfile, exact, frameTicks, header, prepare, readCanonical, readHeader, requireValue, ticks } from "./interchange.js";
import { asset, clip, fields, marker } from "./protocol.js";
import type { Asset, Clip, Marker, Profile, Rate, Snapshot } from "./types.js";

export { VideoInterchangeError, type VideoInterchangeErrorCode } from "./interchange.js";

function clock(fps: Rate, drop: boolean) {
  const nominal = Math.round(fps.num / fps.den);
  const ntsc = fps.den === 1001 && (fps.num === 30000 || fps.num === 24000);
  requireValue(ntsc || (fps.den === 1 && [24, 25, 30, 50, 60].includes(fps.num)), "EDL frame rate");
  requireValue(!drop || (ntsc && nominal === 30), "drop frame requires 30000/1001");
  const separator = drop ? ";" : ":";
  const pad = (n: number) => String(n).padStart(2, "0");

  function format(at: number) {
    let frames = exact(BigInt(at) * BigInt(fps.num), ticks * BigInt(fps.den));
    if (drop) {
      const blocks = Math.floor(frames / 17982);
      const minutes = Math.floor(Math.max(0, frames % 17982 - 2) / 1798);
      frames += 18 * blocks + 2 * minutes;
    }
    const seconds = Math.floor(frames / nominal);
    requireValue(seconds < 86400, "24-hour timecode wrap");
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${separator}${pad(frames % nominal)}`;
  }

  function parse(code: string) {
    const parts = /^(\d\d):(\d\d):(\d\d)([:;])(\d\d)$/.exec(code);
    requireValue(parts && parts[4] === separator, "timecode separator");
    const h = Number(parts[1]), m = Number(parts[2]), s = Number(parts[3]), f = Number(parts[5]);
    requireValue(h < 24 && m < 60 && s < 60 && f < nominal, "timecode bounds");
    requireValue(!(drop && m % 10 && !s && f < 2), "skipped drop-frame label");
    const minutes = h * 60 + m;
    const skipped = drop ? 2 * (minutes - Math.floor(minutes / 10)) : 0;
    return frameTicks((minutes * 60 + s) * nominal + f - skipped, fps);
  }
  return { format, parse };
}

export function exportEdl(state: Snapshot, profile: Profile = defaultProfile, options: { dropFrame?: boolean } = {}): string {
  const { cuts } = prepare(state);
  const info = header(state, profile);
  requireValue(options !== null && typeof options === "object" && !Array.isArray(options), "EDL options");
  const { dropFrame: drop = info.fps.num === 30000 && info.fps.den === 1001 } = options;
  requireValue(typeof drop === "boolean", "EDL dropFrame option");
  const { format } = clock(info.fps, drop);
  const lines = ["TITLE: mayotray.video", `FCM: ${drop ? "DROP" : "NON-DROP"} FRAME`];
  let index = 0;
  for (const c of cuts) {
    requireValue(c.rate.num === 1 && c.rate.den === 1 && !c.curves.length, "EDL supports straight cuts only");
    const { digest, lane, start, sourceIn, sourceOut } = c;
    const times = [sourceIn, sourceOut, start, start + (sourceOut - sourceIn)].map(format);
    if (c.track === "caption") {
      lines.push(`* CAPTION: ${canonical(c)}`);
      continue;
    }
    requireValue(++index <= 999, "EDL event limit");
    const channel = c.track === "video" ? "V" : "A";
    lines.push("", `${String(index).padStart(3, "0")}  AX       ${channel}     C        ${times.join(" ")}`,
      `* FROM CLIP NAME: ${c.id}`, `* COMMENT: ${canonical({ digest, lane })}`);
  }
  for (const a of state.assets) lines.push(`* ASSET: ${canonical(a)}`);
  for (const m of state.markers) lines.push(`* MARKER: ${canonical(m)}`);
  lines.push(`* MAYOTRAY: ${canonical(info)}`);
  return bounded(lines.join("\n") + "\n");
}

export function importEdl(text: string): Snapshot {
  const rows = bounded(text).split(/\r?\n/, 8193);
  requireValue(rows.length <= 8192, "EDL line limit");
  const lines = rows.filter(line => line.length);
  let pos = 0;
  function take(prefix: string) {
    const line = lines[pos++];
    requireValue(line?.startsWith(prefix), `expected ${prefix}`);
    return line!.slice(prefix.length);
  }
  requireValue(take("TITLE: ") === "mayotray.video", "EDL title");
  const mode = take("FCM: ");
  requireValue(mode === "DROP FRAME" || mode === "NON-DROP FRAME", "EDL mode");
  const footer = lines.pop();
  const prefix = "* MAYOTRAY: ";
  requireValue(footer && footer.startsWith(prefix), "EDL metadata");
  const info = readHeader(readCanonical(footer.slice(prefix.length), "EDL metadata"));
  const { parse, format } = clock(info.fps, mode === "DROP FRAME");
  const assets: Asset[] = [], clips: Clip[] = [], markers: Marker[] = [];
  let index = 0;
  while (pos < lines.length) {
    const line = lines[pos]!;
    if (line.startsWith("* ASSET: ")) {
      const a = readCanonical(take("* ASSET: "), "EDL asset");
      requireValue(asset(a), "EDL asset");
      assets.push(a);
    } else if (line.startsWith("* MARKER: ")) {
      const m = readCanonical(take("* MARKER: "), "EDL marker");
      requireValue(marker(m), "EDL marker");
      markers.push(m);
    } else if (line.startsWith("* CAPTION: ")) {
      const c = readCanonical(take("* CAPTION: "), "EDL caption");
      requireValue(clip(c) && c.track === "caption" && c.rate.num === c.rate.den && !c.curves.length, "EDL caption");
      [c.start, c.sourceIn, c.sourceOut, c.start + (c.sourceOut - c.sourceIn)].forEach(format);
      clips.push(c);
    } else {
      const event = /^(\d{3})[ \t]+AX[ \t]+([VA])[ \t]+C[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)$/.exec(line);
      requireValue(event && Number(event[1]) === ++index, "CMX 3600 event");
      pos++;
      const sourceIn = parse(event[3]!), sourceOut = parse(event[4]!);
      const start = parse(event[5]!), end = parse(event[6]!);
      requireValue(sourceOut - sourceIn === end - start, "EDL cut duration");
      const id = take("* FROM CLIP NAME: ");
      const data = readCanonical(take("* COMMENT: "), "EDL clip metadata");
      requireValue(fields(data, "digest", "lane") && typeof data.digest === "string" && typeof data.lane === "number", "EDL clip metadata");
      clips.push({ id, digest: data.digest, lane: data.lane, track: event[2] === "V" ? "video" : "audio",
        sourceIn, sourceOut, start, rate: { num: 1, den: 1 }, offset: 0, curves: [] });
    }
  }
  return assemble(info, assets, clips, markers);
}
