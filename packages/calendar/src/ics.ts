import { HostError } from "@mayotray/host";
import type { CalendarKit } from "./kit.js";
import type { ExportIcsQuery, IcsImportResult, IcsSkippedRdate, ImportIcsQuery, Snapshot } from "./types.js";

export type { IcsImportLoss, IcsImportResult } from "./types.js";
export type IcsImportInput = Omit<ImportIcsQuery, "text"> & { bytes: Uint8Array | ArrayBuffer };

export type IcsExportInput = ExportIcsQuery & { state: Snapshot; partial?: boolean };
export type IcsLoss = IcsSkippedRdate | {
  code: "RecurrenceMaterialized" | "SolarMaterialized" | "LocalTimeMaterialized" | "NamedZoneRequiresRegistry";
  location: string;
  detail: string;
};
export type IcsExportResult = { bytes: Uint8Array<ArrayBuffer>; losses: IcsLoss[] };

export class IcsRefusal extends HostError {
  declare readonly code: "InvalidOptions" | "LossyExport" | "InvalidUtf8" | "LimitExceeded";

  constructor(code: IcsRefusal["code"]) {
    super(code);
    this.name = "IcsRefusal";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function importIcs(kit: Pick<CalendarKit, "importIcs">, input: IcsImportInput): IcsImportResult {
  if (input === null || typeof input !== "object" || Array.isArray(input) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
    Reflect.ownKeys(input).some(key => {
      const field = Object.getOwnPropertyDescriptor(input, key);
      return typeof key !== "string" || !["bytes", "ctx", "partial", "calendarId", "zones"].includes(key) ||
        !field?.enumerable || !Object.hasOwn(field, "value");
    })) throw new IcsRefusal("InvalidOptions");
  const { bytes, ...query } = input;
  if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) ||
    (Object.hasOwn(query, "partial") && typeof query.partial !== "boolean")) throw new IcsRefusal("InvalidOptions");
  if (bytes.byteLength > 2 * 1024 * 1024) throw new IcsRefusal("LimitExceeded");
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new IcsRefusal("InvalidUtf8");
  }
  return kit.importIcs({ ...query, text });
}

export function exportIcs(kit: Pick<CalendarKit, "exportIcs">, { partial, ...query }: IcsExportInput): IcsExportResult {
  if (partial !== undefined && typeof partial !== "boolean") throw new IcsRefusal("InvalidOptions");
  const { text, losses: skippedRdates } = kit.exportIcs({ ...query, reportSkippedRdates: true });
  const { state, window } = query;
  const losses: IcsLoss[] = [];
  if (window != null) {
    state.events.forEach((event, index) => {
      const location = `/events/${index}`;
      if (event.rrule !== null || event.rdates.length || event.exdates.length || event.overrides.length) {
        losses.push({ code: "RecurrenceMaterialized", location,
          detail: "Recurrence, exception and override rules were replaced by occurrences in the requested window." });
      }
      if (event.solar !== undefined) {
        losses.push({ code: "SolarMaterialized", location,
          detail: "Solar timing was replaced by fixed UTC occurrence intervals in the requested window." });
      }
      if (event.zone !== "UTC" || event.allDay) {
        losses.push({ code: "LocalTimeMaterialized", location,
          detail: event.allDay ? "All-day dates were replaced by UTC occurrence intervals." :
            "The event's local zone and timing policies were replaced by UTC occurrence intervals." });
      }
    });
  } else {
    const usedZones = new Set(state.events.map(event => event.zone));
    state.zones.forEach((zone, index) => {
      if (zone.source.mode === "tzif" && usedZones.has(zone.id)) {
        losses.push({ code: "NamedZoneRequiresRegistry", location: `/zones/${index}`,
          detail: "The referenced TZif zone has no embedded VTIMEZONE; the client needs the named zone registry." });
      }
    });
    losses.push(...skippedRdates);
  }
  if (losses.length && partial !== true) throw new IcsRefusal("LossyExport");
  return { bytes: encoder.encode(text), losses };
}
