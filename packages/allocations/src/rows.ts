import { canonical, HostError, parseCanonical, type Row } from "@mayotray/host";
import { fields, metadata, record } from "./protocol.js";
import type { ScheduleRecord, Snapshot } from "./types.js";

export function toRows({ schedules, ...meta }: Snapshot): Row[] {
  const rows = [{ relation: "meta", key: "[]", body: canonical(meta) }];
  for (const { revisions, ...header } of schedules) {
    const postedCounts = revisions.map(r => r.postedCount);
    rows.push({ relation: "schedule", key: canonical(header.scheduleId), body: canonical({ ...header, postedCounts }) });
    revisions.forEach(({ periods, plan }, i) => {
      rows.push({ relation: "revision", key: canonical([header.scheduleId, i]), body: canonical({ periods, plan }) });
    });
  }
  return rows;
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "schedules"> | undefined;
  const headers = new Map<string, Record<string, unknown>>();
  const revisions = new Map<string, unknown>();
  for (const { relation, key, body } of rows) {
    const value = parseCanonical(body);
    if (relation === "meta") {
      stored(key === "[]" && !meta && metadata(value));
      meta = value;
    } else if (relation === "schedule") {
      stored(fields(value, ["scheduleId", "currency", "postedCounts"], ["metadata", "termination"]) &&
        typeof value.scheduleId === "string" && key === canonical(value.scheduleId) && !headers.has(value.scheduleId));
      headers.set(value.scheduleId, value);
    } else {
      stored(relation === "revision" && !revisions.has(key));
      revisions.set(key, value);
    }
  }
  const schedules: ScheduleRecord[] = [];
  for (const id of [...headers.keys()].sort()) {
    const { postedCounts, ...header } = headers.get(id)!;
    stored(Array.isArray(postedCounts) && postedCounts.length <= 256);
    const parts = postedCounts.map((postedCount, i) => {
      const key = canonical([id, i]);
      const part = revisions.get(key);
      stored(fields(part, ["plan", "periods"]));
      revisions.delete(key);
      return { ...part, postedCount };
    });
    const schedule = { ...header, revisions: parts };
    stored(record(schedule));
    schedules.push(schedule);
  }
  stored(meta && !revisions.size && schedules.length <= 256);
  return { ...meta, schedules };
}
