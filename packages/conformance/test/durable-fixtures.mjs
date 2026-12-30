const positional = factory => (sdk, wasm, store) => sdk[factory](wasm, store);
const options = (factory, extra) => (sdk, wasm, store) => sdk[factory]({ wasm, store, ...extra });

export const durableFixtures = {
  allocations: {
    open: options("createDurableAllocations"),
    edits: () => [{
      op: "createSchedule", scheduleId: "service", currency: "USD", metadata: { contract: "annual" },
      plan: { method: "even_periods", targetTotalMinor: "100", remainderPolicy: "last_period" },
      periods: [
        { periodId: "p1", startMs: "0", endMs: "86400000" },
        { periodId: "p2", startMs: "86400000", endMs: "172800000" },
        { periodId: "p3", startMs: "172800000", endMs: "259200000" },
      ],
    }],
  },
  calendar: {
    open: positional("createDurableCalendar"),
    edits: () => [{ op: "createCalendar", calendar: { id: "team", name: "Team" } }],
  },
  commitments: {
    open: options("createDurableCommitments"),
    edits: () => [
      { action: "offer", agreementId: "po", currency: "USD", counterpartyId: "shop",
        lines: [{ lineId: "a", direction: "inbound", itemRef: "bolt", unit: "ea", qtyOffered: "5", unitPriceMinor: "20" }] },
      { action: "commit", agreementId: "po" },
    ],
  },
  config: {
    wasm: "mayotray_config.wasm",
    open: options("createDurableConfig"),
    edits: () => [
      { op: "setKey", schema: { key: "reports.enabled", type: "bool", flag: true } },
      { op: "set", assignment: { layer: "org", key: "reports.enabled", value: { kind: "bool", value: true } } },
    ],
  },
  diagram: {
    open: options("createDurableDiagram"),
    edits: () => [{ op: "addNode", node: { nodeId: "start", label: "Start" } }],
  },
  doc: {
    wasm: "mayotray_doc.wasm",
    open: options("createDurableDoc"),
    edits: () => [{
      op: "setTemplate",
      root: { kind: "deck", title: "Draft" },
      nodes: [{ kind: "slide", id: "intro", title: "Introduction", blocks: [] }],
    }],
  },
  emulate: {
    wasm: "mayotray_emulate.wasm",
    open: options("createDurableEmulate"),
    init: ({ stripeBlueprint, stripeSeed }) => ({ names: [{ blueprint: stripeBlueprint, seed: stripeSeed }] }),
    edits: () => [{ op: "bindInput", service: "stripe", name: "price", value: { kind: "i64Decimal", value: "5400" } }],
  },
  facts: {
    open: positional("createDurableFacts"),
    edits: ({ assertFact, fact }) => [assertFact(fact("member", "aster"))],
  },
  graph: {
    open: options("createDurableGraph"),
    edits: () => [{ op: "addNode", node: { id: "aster", kind: "asset" } }],
  },
  inventory: {
    open: options("createDurableInventory"),
    edits: () => [{
      action: "receive", id: "lot", sku: "pin", location: "warehouse", currency: "USD", quantity: "5", unitCost: "23",
    }],
  },
  ledger: {
    open: options("createDurableLedger"),
    edits: () => [{ op: "createAccount", id: "cash", kind: "asset", currency: "USD" }],
  },
  markdown: {
    open: options("createDurableMarkdown"),
    edits: () => [{ op: "setMarkdown", source: "---\ntitle: Report\n---\n# Plan\n\n## Review\n\n- [ ] Check [[Totals]]\n" }],
  },
  pipeline: {
    wasm: "mayotray_pipeline.wasm",
    open: options("createDurablePipeline"),
    edits: () => [
      { op: "setDefinition", definition: {
        name: "Dispatch", version: 1,
        nodes: [{ id: "start", kind: "trigger" }, { id: "send", kind: "action", target: "https://example.invalid/tasks", method: "POST" }],
        edges: [{ from: "start", to: "send" }],
      } },
      { op: "startRun", runId: "dispatch", atUtc: 0, payload: [] },
    ],
  },
  plan: {
    open: options("createDurablePlan", { calendar: { start: { year: 2026, month: 3, day: 6 } } }),
    edits: () => [{ op: "upsertTask", task: { id: "release", durationHours: 4 } }],
  },
  policy: {
    wasm: "mayotray_policy.wasm",
    open: options("createDurablePolicy"),
    edits: () => [
      { op: "setVocabulary", vocabulary: {
        principal: "org.Role", action: "sales.Action", resource: "sales.Resource",
        enums: [
          { name: "org.Role", members: ["Rep", "VP_Sales"] },
          { name: "sales.Action", members: ["approve_quote"] },
          { name: "sales.Resource", members: ["Quote"] },
        ],
        attributes: [{ name: "sheet_margin", type: "i64" }],
      } },
      { op: "putRule", rule: {
        id: "approve", effect: "permit", principalMatch: "org.Role::Rep", actionMatch: "sales.Action::approve_quote",
        resourceMatch: { kind: "enum_ref", value: "sales.Resource::Quote" }, when: [],
      } },
    ],
  },
  queue: {
    open: options("createDurableQueue"),
    edits: () => [
      { op: "upsertAgent", agent: { id: "triage", active: true, maxConcurrent: 1, skills: ["support"] } },
      { op: "upsertCalendar", calendar: { id: "day", intervals: [{ startMs: 0, endMs: 100 }] } },
      { op: "upsertPolicy", policy: { id: "p", calendarId: "day", firstResponseTargetMs: 5,
        resolutionTargetMs: 20, escalationThresholdsBps: [5000, 10000] } },
      { op: "enqueue", item: { id: "case", createdAtMs: 0, priority: 1, requiredSkills: ["support"], slaPolicyId: "p" } },
    ],
  },
  rates: {
    open: options("createDurableRates"),
    edits: () => [{ op: "append", table: {
      id: "retail", currency: "USD",
      rules: [{ id: "parts", dimensions: { sku: "bolt" }, priority: 1, effectiveFromMs: "0",
        price: { mode: "graduated_tiers", tiers: [{ upToQty: "5", unitRateMinor: "120" }, { unitRateMinor: "100" }] } }],
      taxRules: [
        { id: "base", jurisdiction: "region", dimensions: {}, effectiveFromMs: "0", rateMicroBps: "50000" },
        { id: "local", jurisdiction: "city", dimensions: {}, effectiveFromMs: "0", rateMicroBps: "10000",
          compoundOn: ["base"], exemptCategories: ["food"] },
      ],
    } }],
  },
  reconcile: {
    open: options("createDurableReconcile"),
    edits: () => [
      { op: "addItems", items: ["left", "right"].map(side => ({
        id: side, side, currency: "USD", amountMinor: "1200", dateMs: "0", ref: "invoice-1",
      })) },
      { op: "autoMatch", rules: [{ id: "by-reference", kind: "exact_ref_amount" }] },
    ],
  },
  schedule: {
    open: options("createDurableSchedule"),
    edits: () => [
      { op: "upsertResource", resource: { id: "crew", label: "Crew", capacity: 1, skills: ["fit"],
        availability: [{ startMs: 0, endMs: 100 }] } },
      { op: "upsertJob", job: { id: "fit", label: "Fit", durationMs: 20, priority: 1, requiredSkills: ["fit"],
        requiredCapacity: 1, predecessors: [] } },
    ],
  },
  search: {
    wasm: "mayotray_search.wasm",
    open: options("createDurableSearch"),
    edits: () => [{ op: "upsert", document: { id: "aster", title: "Aster", body: "", tags: "", facets: [] } }],
  },
  sheet: {
    wasm: "tier3_full.wasm",
    open: (sdk, module, store) => sdk.createWorkbook({ module, ...store }),
    edits: () => [{ op: "set", sheetId: 1, row: 1, col: 1, input: "42" }],
  },
  slides: {
    wasm: "mayotray_slides.wasm",
    open: options("createDurableSlides"),
    edits: () => [{ op: "setDeck", deck: { title: "Forecast" }, slides: [{ id: "intro", notes: "Opening" }] }],
  },
  sql: {
    wasm: "mayotray_sql.wasm",
    open: options("createDurableSql"),
    edits: () => [
      { op: "putTable", table: { name: "orders", columns: [{ name: "cents", type: "i64" }],
        rows: [{ id: "o1", values: [{ kind: "i64Decimal", value: "9007199254740993" }] }] } },
      { op: "saveView", name: "sales", sql: "SELECT cents FROM orders" },
    ],
  },
  table: {
    open: positional("createDurableTable"),
    edits: () => [
      { op: "createTable", name: "accounts", columns: [{ name: "name", kind: ["text"], required: true }] },
      { op: "insertRow", table: "accounts", id: "aster", values: { name: ["text", "Aster"] } },
    ],
  },
  timesheets: {
    open: options("createDurableTimesheets"),
    edits: () => [{ op: "recordEntry", entry: { id: "shift", workerId: "alex", costCode: "build",
      kind: "work", workDay: 1, startMs: 0, endMs: 3600000, hourlyRateMinor: 2400 } }],
  },
  todos: {
    open: options("createDurableTodos"),
    edits: () => [
      { op: "upsertList", list: { id: "inbox", name: "Inbox" } },
      { op: "createTodo", todo: { id: "report", listId: "inbox", title: "Prepare report", dueAtMs: "10",
        recurrence: { kind: "weekly", interval: "1", mode: "from_due" },
        checklist: [{ id: "totals", text: "Verify totals", done: false }] } },
      { op: "createTodo", todo: { id: "draft", listId: "inbox", title: "Write draft", parentId: "report" } },
    ],
  },
  video: {
    open: options("createDurableVideo"),
    edits: () => {
      const digest = `sha256:${"a".repeat(64)}`;
      const geometry = { width: 1920, height: 1080, sar: { num: 1, den: 1 }, rotation: 90, mirrorX: true, mirrorY: false };
      return [
        { op: "addAsset", asset: { digest, duration: 35_280_000, geometry } },
        { op: "placeClip", clip: { id: "intro", digest, sourceIn: 30, sourceOut: 330, start: 10,
          rate: { num: 3, den: 2 }, track: "video", lane: 0 } },
        { op: "addMarker", marker: { id: "cue", lock: "source", digest, at: 90, label: "Opening" } },
      ];
    },
  },
  workflow: {
    open: options("createDurableWorkflow", {
      blueprint: {
        id: "purchase",
        states: [{ id: "draft", kind: "initial" }, { id: "paid", kind: "terminal" }],
        transitions: [{ id: "pay", from: "draft", to: "paid" }],
      },
    }),
    edits: () => [{ op: "start", id: "purchase-1", atUtc: 0, requester: "buyer" }],
  },
};
