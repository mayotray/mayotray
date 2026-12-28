import { HostError } from "@mayotray/host";
import type { CalendarKit } from "./kit.js";
import type { ExportIcsQuery, Snapshot } from "./types.js";

export type IcsExportInput = ExportIcsQuery & { state: Snapshot; partial?: boolean };
export type IcsLoss = {
  code: "RecurrenceMaterialized" | "SolarMaterialized" | "LocalTimeMaterialized" | "NamedZoneRequiresRegistry";
  location: string;
  detail: string;
};
export type IcsExportResult = { bytes: Uint8Array<ArrayBuffer>; losses: IcsLoss[] };

export class IcsRefusal extends HostError {
  declare readonly code: "InvalidOptions" | "LossyExport";

  constructor(code: IcsRefusal["code"]) {
    super(code);
    this.name = "IcsRefusal";
  }
}

const encoder = new TextEncoder();

export function exportIcs(kit: Pick<CalendarKit, "exportIcs">, { partial, ...query }: IcsExportInput): IcsExportResult {
  if (partial !== undefined && typeof partial !== "boolean") throw new IcsRefusal("InvalidOptions");
  const text = kit.exportIcs(query);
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
      if (event.zone !== "UTC") {
        losses.push({ code: "LocalTimeMaterialized", location,
          detail: "The event's local zone and timing policies were replaced by UTC occurrence intervals." });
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
  }
  if (losses.length && partial !== true) throw new IcsRefusal("LossyExport");
  return { bytes: encoder.encode(text), losses };
}
