import { plan as validPlan } from "./protocol.js";
import { TICKS_PER_SECOND } from "./types.js";
import type { Plan, Profile } from "./types.js";

export type CaptionOptions = {
  format: "srt" | "webvtt";
  textById: Readonly<Record<string, string>>;
};
export type CaptionFile = { lane: number; format: CaptionOptions["format"]; text: string };

const ticksPerMs = BigInt(TICKS_PER_SECOND / 1000);
const encoder = new TextEncoder();

function milliseconds(tick: number, rounding: Profile["rounding"]) {
  const bias = rounding === "ceil" ? ticksPerMs - 1n : rounding === "nearest" ? ticksPerMs / 2n : 0n;
  return Number((BigInt(tick) + bias) / ticksPerMs);
}

function timestamp(ms: number, format: CaptionOptions["format"]) {
  const hh = String(Math.floor(ms / 3_600_000)).padStart(2, "0");
  const mm = String(Math.floor(ms / 60_000) % 60).padStart(2, "0");
  const ss = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}${format === "srt" ? "," : "."}${String(ms % 1000).padStart(3, "0")}`;
}

function cueText(id: string, { format, textById }: CaptionOptions) {
  const text = textById && Object.hasOwn(textById, id) ? textById[id] : undefined;
  if (typeof text !== "string" || text.length > 4096 || !text.isWellFormed() ||
      encoder.encode(text).length > 4096 || text.includes("\0")) {
    throw new RangeError(`Missing or invalid caption text for ${id}`);
  }
  const lines = text.replace(/\r\n?/g, "\n");
  if (lines.split("\n").some(line => !line.trim()) || (format === "srt" && lines.includes("-->"))) {
    throw new RangeError(`Invalid caption line for ${id}`);
  }
  return format === "srt" ? lines : lines.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function exportCaptions(plan: Plan, options: CaptionOptions): CaptionFile[] {
  if (!validPlan(plan)) throw new RangeError("Invalid caption plan");
  const { format } = options;
  if (format !== "srt" && format !== "webvtt") throw new RangeError("Invalid caption format");
  const lanes = new Map<number, string[]>();
  let lastEnd = 0;
  for (const { clip, start, end } of plan.segments) {
    if (clip.track !== "caption") continue;
    if (clip.curves.length) throw new RangeError("Unsupported caption keyframes");
    const cues = lanes.get(clip.lane) ?? [];
    if (cues.length && start.tick < lastEnd) throw new RangeError("Overlapping captions");
    const a = milliseconds(start.tick, plan.profile.rounding);
    const b = milliseconds(end.tick, plan.profile.rounding);
    if (a === b) throw new RangeError(`Empty millisecond range for ${clip.id}`);
    const number = format === "srt" ? `${cues.length + 1}\n` : "";
    cues.push(`${number}${timestamp(a, format)} --> ${timestamp(b, format)}\n${cueText(clip.id, options)}\n\n`);
    lanes.set(clip.lane, cues);
    lastEnd = end.tick;
  }
  return Array.from(lanes, ([lane, cues]) => ({
    lane, format, text: (format === "webvtt" ? "WEBVTT\n\n" : "") + cues.join(""),
  }));
}
