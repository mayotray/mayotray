import type { Ctx, Tx } from "@mayotray/host";

export type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type CivilDate = { year: number; month: number; day: number };
export type LocalDateTime = { date: CivilDate; hour: number; minute: number; second: number; millisecond: number };
export type LocalPolicy = "first" | "second" | "reject";
export type GapPolicy = "skip" | "shift";
export type StateAssertion = { set: Record<string, string>; priority?: number };
export type SolarEvent = "sunrise" | "sunset" | "solarNoon" | "civilDawn" | "civilDusk" |
  "nauticalDawn" | "nauticalDusk" | "astronomicalDawn" | "astronomicalDusk";
export type Solar = { at: SolarEvent; lat: string; lon: string; offsetMinutes?: number; durationMinutes?: number };
export type Coordinates = { lat: string | number; lon: string | number };
export type SolarInput = Omit<Solar, keyof Coordinates> & Coordinates;
export type SolarTimesQuery = Coordinates & { date: CivilDate; zone: string; days?: number; events?: SolarEvent[] };
export type SolarTime = { at: SolarEvent; date: CivilDate } & (
  | { instantMs: string; local: LocalDateTime; none: null }
  | { instantMs: null; local: null; none: "alwaysAbove" | "alwaysBelow" }
);
export type TraceQuery = { eventId: string; recurrenceId: LocalDateTime };
export type InstanceTrace = { solar: SolarTime | null } & (
  | (Interval & { exists: true; reason: "scheduled" | "shifted" | "override" | "solar" })
  | { exists: false; reason: "notInSeries" | "nonexistentLocalTime" | "noSolarEvent" | "excluded" | "cancelled";
      startMs: null; endMs: null }
);
export type CompletionQuery = { completedMs: string; days: number; zone: string; policy?: LocalPolicy; gap?: GapPolicy };
export type ExportIcsQuery = { window?: Interval };
export type IcsSkippedRdate = { code: "NonexistentRdate"; location: string; detail: string };
export type ImportIcsQuery = { text: string; ctx: Ctx; calendarId?: string; zones?: Zone[]; partial?: boolean };
export type IcsImportLoss = {
  code: "InvalidComponent" | "InvalidDate" | "InvalidDuration" | "InvalidEvent" | "InvalidLine" |
    "InvalidOverride" | "InvalidRule" | "InvalidText" | "InvalidZone" | "DuplicateUid" | "FloatingTime" |
    "OverrideMetadata" | "UnsupportedComponent" | "UnsupportedParameter" | "UnsupportedProperty" |
    "Utf8Bom" | "ZoneMismatch";
  detail: string;
  location: string;
};
export type IcsImportResult = { snapshot: Snapshot; losses: IcsImportLoss[] };
export type Weekday = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su";
export type Calendar = { id: string; name: string };
export type HolidaySet = { id: string; dates: CivilDate[] };
export type BusinessSchedule = { holidaySets: string[]; workweek: Weekday[] };
export type Zone = { id: string; source: { mode: "fixed"; offset: string } | { mode: "tzif"; bytes: string } };
export type Replacement = { start: LocalDateTime; durationMs: string };
export type OccurrenceOverride = { recurrenceId: LocalDateTime; replacement: Replacement | null; state?: StateAssertion };

export type CalendarEvent = {
  id: string;
  allDay?: boolean;
  calendarId: string;
  cancelled?: boolean;
  description?: string;
  location?: string;
  start: LocalDateTime;
  zone: string;
  durationMs: string;
  busy: boolean;
  tentative?: boolean;
  title?: string;
  categories?: string[];
  state?: StateAssertion;
  solar?: Solar;
  gap?: GapPolicy;
  policy: LocalPolicy;
  rrule: string | null;
  rdates: LocalDateTime[];
  exdates: LocalDateTime[];
  overrides: OccurrenceOverride[];
};

type EventDefaults = "zone" | "busy" | "policy" | "rrule" | "rdates" | "exdates" | "overrides";
export type CalendarEventInput = Omit<CalendarEvent, EventDefaults | "solar"> &
  Partial<Pick<CalendarEvent, EventDefaults>> & { solar?: SolarInput };

export type Edit =
  | { op: "createCalendar"; calendar: Calendar }
  | { op: "deleteCalendar"; calendarId: string }
  | { op: "upsertEvent"; event: CalendarEvent }
  | { op: "deleteEvent"; eventId: string }
  | { op: "addException"; eventId: string; recurrenceId: LocalDateTime }
  | { op: "overrideOccurrence"; eventId: string; instance: OccurrenceOverride }
  | { op: "defineHolidaySet"; holidaySet: HolidaySet }
  | { op: "registerZone"; zone: Zone };

export type Snapshot = {
  schema: 1;
  engine: "mayotray.calendar/1";
  tx: Tx;
  ctx: Ctx;
  calendars: Calendar[];
  events: CalendarEvent[];
  holidaySets: HolidaySet[];
  zones: Zone[];
};

export type Change<T> = { id: string; before: T | null; after: T | null };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedCalendars: Change<Calendar>[];
  changedEvents: Change<CalendarEvent>[];
  changedHolidaySets: Change<HolidaySet>[];
};

export type Interval = { startMs: string; endMs: string };
export type Occurrence = Interval & { busy: boolean; calendarId: string; eventId: string; recurrenceId: LocalDateTime };
export type Availability = { busy: Interval[]; free: Interval[] };
export type EventConflict = Interval & { eventId: string };
export type FreeBusyQuery = Interval & { calendarIds: string[]; minDurationMs: string };
export type ConflictQuery = { proposedEvent: CalendarEvent; windowEndMs: string };
export type BusinessDaysQuery = { schedule: BusinessSchedule; startDate: CivilDate; delta: number };
