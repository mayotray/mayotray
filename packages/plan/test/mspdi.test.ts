import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createPlan, HostError } from "@mayotray/plan";
import { exportMspdi, importMspdi, PlanInterchangeError } from "@mayotray/plan/mspdi";
import type { MspdiProject, PlanInterchangeErrorCode } from "@mayotray/plan/mspdi";
import tools from "@mayotray/plan/mspdi/tools.json" with { type: "json" };
import { loadPlanWasm } from "@mayotray/plan/node";
import { Ajv2020 } from "ajv/dist/2020.js";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";
import { replay } from "./mspdi-replay.js";

const wasm = new WebAssembly.Module(loadPlanWasm());
const plan = createPlan({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const calendar = { start: { year: 2026, month: 3, day: 6 } };
const ns = "http://schemas.microsoft.com/project";
const xml = (tasks = "", extra = "") => `<Project xmlns="${ns}"><StartDate>2026-03-06T09:00:00</StartDate>${extra}<Tasks>${tasks}</Tasks></Project>`;
const row = (body = "", uid = 1) => `<Task><UID>${uid}</UID><Duration>PT1H</Duration>${body}</Task>`;
const link = (uid: number, body = "") => `<PredecessorLink><PredecessorUID>${uid}</PredecessorUID>${body}</PredecessorLink>`;

function refuses(run: () => unknown, code?: PlanInterchangeErrorCode) {
  expect(run).toThrow(expect.toSatisfy((e: unknown) => e instanceof PlanInterchangeError && e instanceof HostError &&
    e.name === "PlanInterchangeError" && (!code || e.code === code) &&
    e.details.location === e.location && e.details.detail === e.detail && e.location.length > 0 && e.detail.length > 0));
}

it("preserves outline metadata and replays only the working tasks through the packaged plan", () => {
  const result = replay(wasm);
  const { imported, exported, state, schedule } = result;
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm)).toHaveLength(6);
  expect(result.validation).toEqual({ tx: "1" });
  expect(imported.losses).toEqual([]);
  expect(imported.project.name).toBe("Release & handoff");
  expect(imported.project.tasks[2]).toMatchObject({
    name: "Build 🔨", id: "42", uid: 42, rowId: 2, outlineNumber: "1.1", wbs: "A.1", outlineLevel: 2,
    notes: "check <&>\r\nship", start: "2026-03-06T09:00:00", finish: "2026-03-06T17:00:00",
    baselines: [{ number: 0, start: "2026-03-06T09:00:00", durationHours: 6 }],
  });
  expect(state.tasks).toEqual([
    { id: "42", durationHours: 8, durationDays: 0, progress: 25, delayHours: 0 },
    { id: "7", durationHours: 0, durationDays: 0, progress: 0, delayHours: 0, dependencies: [{ from: "42", kind: "FS", lag: 1 }] },
  ]);
  expect(schedule.makespan).toBe(9);
  expect(schedule.finishMs).toBe(String(Date.UTC(2026, 2, 9, 10)));
  expect(exported.losses).toEqual([]);
  expect(importMspdi(exported.xml)).toEqual(imported);
  expect(exportMspdi(importMspdi(exported.xml).project)).toEqual(exported);
  expect(replay(wasm)).toEqual(result);
});

it("runs the same project in a browser bundle without Node globals", async () => {
  const bundle = await rolldown({
    input: fileURLToPath(new URL("./mspdi-replay.ts", import.meta.url)), platform: "browser",
    transform: { define: { "import.meta.url": JSON.stringify("https://example.invalid/plan.js") } },
  });
  try {
    const { output: [entry] } = await bundle.generate({ format: "iife", name: "boundary" });
    expect(entry.imports).toEqual([]);
    const json = runInNewContext(`${entry.code}\nJSON.stringify(boundary.replay(new WebAssembly.Module(bytes)))`, {
      TextEncoder, TextDecoder, URL, bytes: loadPlanWasm(),
    });
    expect(json).toBe(JSON.stringify(replay(wasm)));
  } finally {
    await bundle.close();
  }
});

it("resolves forward UIDs independently of row IDs and keeps all four signed lag types", () => {
  const links = ["FF", "FS", "SF", "SS"].map((kind, i) => ({
    kind, lag: i - 2, from: "90",
  }));
  const source = xml(row(links.map(({ lag }, i) => link(90, `<Type>${i}</Type><LinkLag>${lag * 600}</LinkLag>`)).join("")) + row("", 90));
  const imported = importMspdi(source);
  expect(imported.edits[0]!.task.dependencies).toEqual(links);
  const { xml: saved } = exportMspdi(imported.project);
  expect(saved).toContain("<Type>0</Type><LinkLag>-1200</LinkLag><LagFormat>5</LagFormat>");
  expect(importMspdi(saved)).toEqual(imported);
  const { state } = plan.init({ calendar, ctx });
  const after = plan.apply({ state, ctx, baseTx: state.tx, edits: imported.edits }).state;
  expect(plan.schedule({ state: after }).makespan).toBe(2);
});

it("exports native identifiers, actuals and constraints without reusing names as keys", () => {
  const initial = plan.init({ ctx, calendar: { ...calendar, startHour: 8, hoursPerDay: 6 } }).state;
  const at = { date: calendar.start, hour: 8 };
  const { state } = plan.apply({ state: initial, baseTx: initial.tx, ctx, edits: [
    { op: "upsertTask", task: { id: "work", durationDays: 1, durationHours: 2, progress: 45, actualStart: at } },
    { op: "upsertTask", task: { id: "gate", constraint: { kind: "SNET", at }, dependencies: [{ from: "work", kind: "FS" }] } },
  ] });
  const output = exportMspdi(state);
  expect(output.xml).toContain("<Duration>PT8H0M0S</Duration>");
  expect(output.xml).toContain("<MinutesPerDay>360</MinutesPerDay>");
  const { project, edits } = importMspdi(output.xml);
  const empty = plan.init({ ctx, calendar: project.calendar }).state;
  const copy = plan.apply({ state: empty, baseTx: empty.tx, ctx, edits }).state;
  expect(plan.schedule({ state: copy })).toEqual(plan.schedule({ state }));
  expect(exportMspdi(copy)).toEqual(output);
  expect(importMspdi(output.xml.replaceAll(/<Name>[^<]*<\/Name>/g, "<Name>Same</Name>")).edits).toEqual(edits);
});

it("allocates missing IDs around explicit IDs without renumbering numeric plan keys", () => {
  const project = { calendar, tasks: [
    { id: "design", rowId: 3 }, { id: "1" }, { id: "10" }, { id: "test", uid: 2 },
  ] };
  const copy = importMspdi(exportMspdi(project).xml);
  expect(copy.project.tasks.map(t => [t.id, t.uid, t.rowId])).toEqual([
    ["design", 3, 3], ["1", 1, 2], ["10", 10, 1], ["test", 2, 4],
  ]);
  expect(exportMspdi(copy.project)).toEqual(exportMspdi(project));
  const summary = `<Task><UID>1</UID><OutlineLevel>1</OutlineLevel></Task>`;
  const task = row("<OutlineLevel>2</OutlineLevel>", 2);
  expect(importMspdi(xml(summary + task)).edits.map(e => e.task.id)).toEqual(["2"]);
  refuses(() => importMspdi(xml(summary)));
});

it("uses exact units and accepts real Gregorian dates including leap centuries", () => {
  for (const [raw, expected] of [["PT7200.000S", 2], ["PT60M", 1], ["PT0S", 0], ["PT16384H0M0S", 16384]] as const) {
    const data = xml(row("<Start>2000-02-29T01:02:03</Start>")).replace("PT1H", raw);
    expect(importMspdi(data).edits[0]!.task.durationHours).toBe(expected);
  }
  for (const lag of [-2147483648, 2147483647]) {
    const { xml } = exportMspdi({ calendar, tasks: [{ id: "a" }, { id: "b", dependencies: [{ from: "a", kind: "SF", lag }] }] });
    expect(importMspdi(xml).edits[1]!.task.dependencies?.[0]?.lag).toBe(lag);
  }
  for (const input of [xml(row()).replace("PT1H", "PT59M59S"), xml(row(link(2, "<LinkLag>-1</LinkLag>")) + row("", 2)),
    xml().replace("09:00:00", "09:30:00"), xml("", "<MinutesPerDay>481</MinutesPerDay>")]) {
    refuses(() => importMspdi(input, { partial: true }), "Inexact");
  }
});

it("reports every dropped construct by location and never opts in implicitly", () => {
  const input = xml(row("<Cost>7</Cost>"), "<Resources/><Assignments/>");
  refuses(() => importMspdi(input), "LossyConversion");
  const converted = importMspdi(input, { partial: true });
  expect(converted.losses.map(l => l.location)).toEqual(["Project/Resources", "Project/Assignments", "Tasks/Task[1]/Cost"]);
  expect(converted.edits).toHaveLength(1);
  const project: MspdiProject = {
    calendar: { ...calendar, workweek: ["mo"], holidaySets: [{ id: "off", dates: [calendar.start] }] },
    resources: [{ id: "crew", capacity: 1 }],
    tasks: [{ id: "a", assignments: [{ resource: "crew", units: 1 }], delayHours: 2 }],
  };
  refuses(() => exportMspdi(project), "LossyConversion");
  const partial = exportMspdi(project, { partial: true });
  expect(partial.losses.map(l => l.location)).toEqual([
    "calendar/workweek", "calendar/holidaySets", "resources", "Tasks/Task[1]/assignments", "Tasks/Task[1]/delayHours",
  ]);
  expect(importMspdi(partial.xml).edits[0]!.task).toEqual({ id: "a", delayHours: 0, durationDays: 0, durationHours: 0, progress: 0 });
  for (const options of [null, { partial: 1 }, { partial: "false" }, { patial: true }]) {
    refuses(() => importMspdi(input, options as never), "InvalidOptions");
    refuses(() => exportMspdi(project, options as never), "InvalidOptions");
  }
});

it("accepts scoped prefixes, XML escapes, comments and normalized line endings", () => {
  const named = xml(row("<Name>&lt;&amp;&quot;&apos;&gt;<!-- gap -->\r\n&#9;&#x10FFFF;</Name>"))
    .replace("xmlns=", "xmlns:p=").replace(/<(\/?)([A-Z])/g, "<$1p:$2");
  const result = importMspdi("\uFEFF" + named);
  expect(result.project.tasks[0]!.name).toBe("<&\"'>\n\t\u{10ffff}");
  expect(importMspdi(exportMspdi(result.project).xml)).toEqual(result);
});

it("escapes all user strings and decodes entity references just once", () => {
  const payload = `</Name><Task><UID>77</UID></Task>]]>\r\n"' &lt; &#13; <!DOCTYPE x>`;
  const { xml } = exportMspdi({ name: payload, calendar, tasks: [{ id: "one", name: payload, notes: payload, wbs: payload }] });
  expect(xml.match(/<Task>/g)).toHaveLength(1);
  expect(xml).not.toContain("<!DOCTYPE");
  expect(xml).toContain("&quot;&apos; &amp;lt; &amp;#13; &lt;!DOCTYPE x&gt;");
  const { project } = importMspdi(xml);
  expect(project.name).toBe(payload);
  expect(project.tasks).toMatchObject([{ name: payload, notes: payload, wbs: payload }]);
});

it("refuses DTDs, recursive entities and invalid XML scalars even in ignored subtrees", () => {
  for (const attack of [
    `<!DOCTYPE Project [<!ENTITY x SYSTEM "file:///local">]>${xml(row("<Name>&x;</Name>"))}`,
    `<!DOCTYPE Project [<!ENTITY x "x"><!ENTITY y "${"&x;".repeat(10)}"><!ENTITY z "${"&y;".repeat(10)}">]>${xml()}`,
    "<!EnTiTy x SYSTEM 'https://invalid.example/'>", xml(row("<Notes>&unknown;</Notes>")),
  ]) refuses(() => importMspdi(attack, { partial: true }), "UnsafeXml");
  for (const value of ["&#0;", "&#xD800;", "&#57343;", "&#xFFFE;", "&#xFFFF;", "&#x110000;", "&#xFFFFFFFF;",
    "&#9999999999;", "&#1114112;", "&#xB;", "&#-1;", "&#x;", "&bad", "&;", "]]>", "\u0000", "\uDFFF", "\uFFFE"]) {
    refuses(() => importMspdi(xml("", `<Extra>${value}</Extra>`), { partial: true }), "InvalidXml");
  }
  for (const value of ["\u000B", "\uD800", "\uFFFF"]) {
    refuses(() => exportMspdi({ calendar, tasks: [{ id: "ok", notes: value }] }), "InvalidXml");
  }
});

it("bounds bytes, nesting, element count, output and graph size", () => {
  const nested = (n: number) => xml("", "<X>".repeat(n) + "</X>".repeat(n));
  expect(importMspdi(nested(31), { partial: true }).losses).toHaveLength(1);
  for (const input of [nested(32), "x".repeat(8388609), "é".repeat(4194305), xml("", "<X/>".repeat(131072)),
    xml(row().repeat(1025)), xml(row("<Notes>" + "n".repeat(65537) + "</Notes>"))]) {
    refuses(() => importMspdi(input, { partial: true }), "LimitExceeded");
  }
  const tasks = Array.from({ length: 32 }, (_, i) => ({ id: String(i), notes: "&".repeat(65536) }));
  refuses(() => exportMspdi({ calendar, tasks }), "LimitExceeded");
});

it("rejects malformed documents, namespace spoofing and mixed or ambiguous structures", () => {
  for (const document of [
    "", xml().replace(ns, "other"), xml().replace("<Tasks>", '<Tasks xmlns="">'), xml().replace("<Tasks>", "<a:Tasks>"),
    xml().replace("<Tasks>", `<Tasks xmlns="${ns}" xmlns="${ns}">`), xml().replace("</Tasks>", "</Task>"),
    xml().replace("<Tasks>", "<Tasks attr='x'>"), xml().replace("<Tasks>", "<Tasks>a"), xml() + xml(),
    "<?xml version='1.1'?>" + xml(), xml() + "<!-- bad -- comment -->", xml() + "x", "<![CDATA[ ]]>" + xml(),
    xml(row("<Name><Name>nested</Name></Name>")), xml(row("<UID>1</UID>")), xml(row("<Notes>A</Notes><Notes>B</Notes>")),
    xml(row("<Name>unterminated")), xml().replace("<Tasks>", "<Tasks><![CDATA["), xml().replace("StartDate", "Begin"),
  ]) refuses(() => importMspdi(document, { partial: true }));
});

it("does not turn malformed task facts or graphs into partial plans", () => {
  for (const body of [
    row() + row(), row("<ID>1</ID>") + row("<ID>1</ID>", 2), row("<Milestone>2</Milestone>"),
    row("<OutlineLevel>2</OutlineLevel>"), row("<PercentComplete>101</PercentComplete>"), row(link(9)),
    row(link(1)), row(link(2)) + row(link(1), 2), row() + row(link(1) + link(1), 2),
    row(link(1, "<Type>4</Type>")), row(link(2, "<LinkLag>1288490188800</LinkLag>")) + row("", 2),
    row(link(2, "<CrossProject>1</CrossProject>")) + row("", 2), row(link(2, "<LagFormat>19</LagFormat>")) + row("", 2),
    row("<Start>1900-02-29T12:00:00</Start>"), row("<Finish>2026-04-31T00:00:00</Finish>"),
    row("<Start>2026-02-28T08:00:00</Start><Finish>2026-02-28T07:59:59</Finish>"),
    row("<ConstraintType>2</ConstraintType>"), row("<Baseline><Number>11</Number></Baseline>"),
    ...["PT", "PT1.5H", "PT1.01S", "PT-1H", "PT9999999999999999H", "PT16385H"].map(raw => row().replace("PT1H", raw)),
  ]) refuses(() => importMspdi(xml(body), { partial: true }));
});

it("wraps invalid JS inputs, including getter exceptions, in the public error contract", () => {
  for (const input of [null, 0, {}, [], true]) refuses(() => importMspdi(input as never));
  for (const input of [null, {}, { calendar, tasks: new Array(1) }, { calendar, tasks: [null] },
    { calendar, tasks: [{ id: "a", durationDays: 0.1 }] }, { calendar, tasks: [{ id: "a", progress: NaN }] },
    { calendar, tasks: [{ id: "a", dependencies: [null] }] }, { calendar, tasks: [{ id: "<broken>" }] },
    { calendar, tasks: [{ id: "a", get name() { throw new RangeError(); } }] },
  ]) refuses(() => exportMspdi(input as never, { partial: true }));
});

it("publishes closed, paged draft 2020-12 tool schemas", () => {
  const ajv = new Ajv2020();
  expect(tools.map(t => t.name)).toEqual(["mayotray.plan.mspdi.importMspdi", "mayotray.plan.mspdi.exportMspdi"]);
  for (const tool of tools) {
    const read = tool.mode === "read";
    const input = ajv.compile(tool.inputSchema);
    const output = ajv.compile(tool.outputSchema);
    const page = { [read ? "textRef" : "projectRef"]: "ref", limit: 10, skip: 0, partial: true };
    expect(input(page)).toBe(true);
    expect(input({ ...page, limit: 257 })).toBe(false);
    expect(input({ ...page, unknown: true })).toBe(false);
    expect(output({ [read ? "projectRef" : "textRef"]: "ref", losses: [{ location: "X", detail: "Y" }], total: 1, omitted: 0 })).toBe(true);
    expect(output({})).toBe(false);
  }
});
