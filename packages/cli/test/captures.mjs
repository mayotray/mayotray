import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { canonical, compileBuild, MemoryStorage, UseLog } from "@mayotray/host";
import { allocationsWasmUrl, createAllocations, createDurableAllocations } from "@mayotray/allocations";
import { brainWasmUrl, createBrain } from "@mayotray/brain";
import { createWorkbook } from "@mayotray/sheet";
import { createXlsxCodec, xlsxWasmUrl } from "@mayotray/sheet/xlsx";
import { calendarEvent, createCalendar, calendarWasmUrl, localDateTime } from "@mayotray/calendar";
import { commitmentsWasmUrl, createCommitments } from "@mayotray/commitments";
import { createDiagram, diagramWasmUrl } from "@mayotray/diagram";
import { createDoc, docWasmUrl } from "@mayotray/doc";
import { createDocxCodec } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { createGraph, graphWasmUrl } from "@mayotray/graph";
import { createDurableLedger, createLedger, ledgerWasmUrl } from "@mayotray/ledger";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createDurableMarkdown, markdownWasmUrl } from "@mayotray/markdown";
import { createPdf, pdfWasmUrl } from "@mayotray/pdf";
import { createDurableTodos, createTodos, todosWasmUrl } from "@mayotray/todos";
import { exportVtodo } from "@mayotray/todos/vtodo";
import { createWorkflow, workflowWasmUrl } from "@mayotray/workflow";
import { link, palette, timetravel } from "./durable.mjs";
import { history } from "./history.mjs";
import { records } from "./records.mjs";
import { planning } from "./planning.mjs";
import { rates } from "./rates.mjs";
import { inventory } from "./inventory.mjs";
import { policy } from "./policy.mjs";
import { measured } from "./measured.mjs";
import { emulate } from "./emulate.mjs";
import { pipeline } from "./pipeline.mjs";
import { slides } from "./slides.mjs";
import { sql } from "./sql.mjs";
import { video } from "./video.mjs";
import { config } from "./config.mjs";
import { csv } from "./csv.mjs";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const hash = obj => createHash("sha256").update(canonical(obj)).digest("hex");
const load = url => compileBuild(readFileSync(url));
const sheet = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm")));
const set = (input, i) => ({ op: "set", sheetId: 1, row: 1, col: i + 1, input });
async function book(...inputs) {
  const host = createWorkbook({ module: sheet, doc: "book", requireBuild: true, sampleContext: () => ctx });
  await host.create({ requestId: "new" });
  await host.apply({ requestId: "write", baseTx: "0", edits: inputs.map(set) });
  return host;
}
const mutate = (kit, edits, initial = kit.init({ ctx })) =>
  kit.apply({ state: initial.state, ctx, baseTx: "0", edits }).state;

function withStoredPart(zip, data) {
  const end = Buffer.from(zip.subarray(zip.length - 22));
  assert.equal(end.readUInt32LE(0), 0x06054b50);
  const directoryOffset = end.readUInt32LE(16);
  const directory = Buffer.from(zip.subarray(directoryOffset, -22));
  const name = Buffer.from("decoy.bin");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4);
  const prefix = Buffer.concat([local, name, data]);
  for (let at = 0; at < directory.length;) {
    assert.equal(directory.readUInt32LE(at), 0x02014b50);
    directory.writeUInt32LE(directory.readUInt32LE(at + 42) + prefix.length, at + 42);
    at += 46 + directory.readUInt16LE(at + 28) + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  const count = end.readUInt16LE(10) + 1;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length + central.length + name.length, 12);
  end.writeUInt32LE(directoryOffset + prefix.length, 16);
  const comment = Buffer.from("Mayotray archive regression");
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([prefix, zip.subarray(0, directoryOffset), central, name, directory, end, comment]);
}

export async function capture(group, bin, runtimes = [process.execPath]) {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-cli-"));
  const save = (file, input) => {
    const path = join(dir, file);
    writeFileSync(path, Buffer.isBuffer(input) ? input : canonical(input));
    return path;
  };
  let captures = 0;
  function run(args, input, status = 0, after) {
    const file = args[0] === "preview" && args[1] !== "-" && args[1];
    const original = file && readFileSync(file);
    let first;
    for (const runtime of runtimes) {
      const result = spawnSync(runtime, [bin, ...args, "--json"], {
        encoding: "utf8", input: typeof input === "string" || Buffer.isBuffer(input) ? input : canonical(input),
      });
      const { stdout, stderr } = result;
      assert.equal(result.status, status, `${runtime} ${args.join(" ")}: ${stdout} ${stderr}`);
      assert.equal(stderr, "");
      const report = JSON.parse(stdout);
      assert.equal(stdout, `${canonical(report)}\n`);
      assert.equal(report.ok, status === 0);
      if (file) assert.deepEqual(readFileSync(file), original);
      if (first) assert.equal(stdout, first);
      after?.();
      first = stdout;
    }
    captures++;
    return JSON.parse(first);
  }
  function check(args, input, status, expected, human = false) {
    const flags = human ? args : [...args, "--json"];
    const severity = status ? "error" : "info";
    const output = human ? expected : canonical({ ok: status === 0, severity, digest: null, losses: [], items: [],
      counts: { total: 0 }, omitted: 0, ...expected }) + "\n";
    for (const runtime of runtimes) {
      const result = spawnSync(runtime, [bin, ...flags], { encoding: "utf8", input: typeof input === "object" &&
        !Buffer.isBuffer(input) ? canonical(input) : input });
      const actual = { status: result.status, stdout: result.stdout, stderr: result.stderr };
      const error = human && status;
      assert.deepEqual(actual, { status, stdout: error ? "" : output, stderr: error ? output : "" },
        `${runtime} ${flags.join(" ")}\n${JSON.stringify(actual)}\nexpected: ${output}`);
    }
    captures++;
  }
  try {
    const suite = { history, link, palette, timetravel, records, planning, rates, inventory, measured, emulate, pipeline, policy, slides, sql, video, config, csv }[group];
    if (suite) await suite(run, save, check);
    if (group === "markdown") {
      const host = createDurableMarkdown({ wasm: load(markdownWasmUrl), store: {
        brain: createBrain({ wasm: load(brainWasmUrl) }), doc: "report", actor: "cli", storage: new MemoryStorage(),
        requireBuild: true, sampleContext: () => ctx, authorize: () => true,
      } });
      const source = "\uFEFF--- \ntítulo: Report\ndraft:\nweight: 1.25000000000001\n---\t\n" +
        "# Plan\n\n## Review\n\n- [ ] Check [totals](./totals.md)\n\n# Published\n\n- [x] File report\n";
      await host.create({ requestId: "new" });
      await host.apply({ requestId: "write", baseTx: "0", edits: [{ op: "setMarkdown", source }] });
      const { state } = await host.snapshot();
      assert.deepEqual(state.frontmatter, { "": [["título", "Report"]], draft: null, weight: "1.25000000000001" });
      assert.equal(state.links[0].kind, "internal");
      const file = save("report.json", state);
      const pins = save("report.pins", { start: await host.pin("0"), end: await host.pin() });
      const slice = await host.slice("0");
      function compare(verb, ...flags) {
        const report = run([verb, file, "--kind", "markdown", ...flags], "");
        assert.equal(report.digest, hash(state));
        assert.deepEqual(run([verb, "-", "--at", state.tx, "--pins", pins, ...flags], slice), report);
        return report;
      }
      assert.deepEqual(compare("inspect", "--skip", "1", "--limit", "1").items, [state.sections[1]]);
      assert.equal(compare("audit").counts.open, 1);
      assert.deepEqual(compare("trace", "--target", "review").items, state.sections.slice(0, 2));
      assert.deepEqual(compare("impact", "--target", "plan").items, [state.sections[1], state.tasks[0]]);
      const edit = { op: "toggleTask", taskIndex: state.tasks[0].taskIndex };
      const next = host.kit.apply({ state, ctx, baseTx: state.tx, edits: [edit] });
      const result = compare("preview", "--set", canonical(edit));
      assert.deepEqual(result.diff, next.diff);
      assert.deepEqual(result.audit, run(["audit", "-"], next.state));
      const metadata = { op: "setFrontmatterKey", key: "título", value: { reviewer: "Ada" } };
      const updated = host.kit.apply({ state, ctx, baseTx: state.tx, edits: [metadata] });
      assert.deepEqual(compare("preview", "--set", canonical(metadata)).audit, run(["audit", "-"], updated.state));
      run(["audit", "-"], { ...state, tasks: [] }, 2);
      run(["trace", "-", "--target", "missing"], state, 2);
    }
    if (group === "allocations") {
      const wasm = load(allocationsWasmUrl);
      const kit = createAllocations({ wasm });
      const host = createDurableAllocations({ wasm, store: {
        brain: createBrain({ wasm: load(brainWasmUrl) }), doc: "service", actor: "cli", storage: new MemoryStorage(),
        requireBuild: true, sampleContext: () => ctx, authorize: () => true,
      } });
      const scheduleId = "contract";
      const plan = { method: "even_periods", targetTotalMinor: "100", remainderPolicy: "first_period" };
      const periods = ["one", "two", "three"].map((periodId, i) => ({
        periodId, startMs: String(i * 86400000), endMs: String((i + 1) * 86400000),
      }));
      const post = periodId => ({ op: "markPosted", scheduleId, periodId });
      await host.create({ requestId: "new" });
      await host.apply({ requestId: "plan", baseTx: "0", edits: [
        { op: "createSchedule", scheduleId, currency: "USD", periods, plan }, post("one"),
      ] });
      const { state } = await host.snapshot();
      const file = save("allocations.json", state);
      const pins = save("allocations.pins", { start: await host.pin("0"), end: await host.pin() });
      const slice = await host.slice("0");
      function compare(verb, ...flags) {
        const report = run([verb, file, "--kind", "allocations", ...flags], "");
        assert.equal(report.digest, hash(state));
        assert.deepEqual(run([verb, "-", "--at", state.tx, "--pins", pins, ...flags], slice), report);
        return report;
      }
      assert.deepEqual(compare("inspect").items, [{ scheduleId, currency: "USD", revisions: 1, terminated: false }]);
      assert.deepEqual(compare("audit").items, []);
      const trace = compare("trace", "--target", scheduleId, "--skip", "1", "--limit", "1");
      assert.deepEqual(trace.items, [{ revision: 1, plan, postedCount: 1, period: periods[1] }]);
      assert.equal(trace.omitted, 2);
      const open = kit.getSchedule({ state, scheduleId }).periods.filter(period => !period.posted);
      assert.equal(open.length, 2);
      assert.deepEqual(compare("impact", "--target", scheduleId).items, open);
      const edit = post("two");
      const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
      const result = compare("preview", "--set", canonical(edit));
      assert.deepEqual(result.diff, next.diff);
      assert.deepEqual(result.audit, run(["audit", "-"], next.state));
      const calendar = { op: "modifySchedule", scheduleId, effectiveMs: periods[1].startMs,
        plan: { ...plan, method: "exact_day_proration", weightMode: "period_weight",
          serviceStartMs: periods[1].startMs, serviceEndMs: periods[2].endMs },
        periods: periods.slice(1).map((period, i) => ({ ...period, weight: String(i + 1) })) };
      const forecast = kit.apply({ state, baseTx: state.tx, ctx, edits: [calendar] });
      const preview = compare("preview", "--set", canonical(calendar));
      assert.deepEqual(preview.diff, forecast.diff);
      assert.deepEqual(preview.audit, run(["audit", "-"], forecast.state));
      run(["audit", "-"], { ...state, schedules: [{}] }, 2);
      run(["trace", "-", "--target", "missing"], state, 2);
    }
    if (group === "todos") {
      const wasm = load(todosWasmUrl);
      const kit = createTodos({ wasm });
      const host = createDurableTodos({ wasm, store: {
        brain: createBrain({ wasm: load(brainWasmUrl) }), doc: "tasks", actor: "cli", storage: new MemoryStorage(),
        requireBuild: true, sampleContext: () => ctx, authorize: () => true,
      } });
      const listId = "inbox";
      const create = (id, fields = {}) => ({ op: "createTodo", todo: { id, listId, title: id, ...fields } });
      await host.create({ requestId: "new" });
      await host.apply({ requestId: "tasks", baseTx: "0", edits: [
        { op: "upsertList", list: { id: listId, name: "Inbox" } },
        { op: "upsertList", list: { id: "project", name: "Project" } },
        create("report"), create("draft", { parentId: "report" }),
        create("outline", { parentId: "draft", dueAtMs: "9007199254740993" }),
        create("other", { dueAtMs: "1706702400000", recurrence: { kind: "monthly", mode: "from_due", interval: "1" } }),
      ] });
      const { state } = await host.snapshot();
      const file = save("todos.json", state);
      const pins = save("todos.pins", { start: await host.pin("0"), end: await host.pin() });
      const slice = await host.slice("0");
      function compare(verb, ...flags) {
        const report = run([verb, file, "--kind", "todos", ...flags], "");
        assert.equal(report.digest, hash(state));
        assert.deepEqual(run([verb, "-", "--at", state.tx, "--pins", pins, ...flags], slice), report);
        return report;
      }
      const inspected = compare("inspect", "--skip", "1", "--limit", "1");
      const { id, title, status } = state.todos[1];
      assert.deepEqual(inspected.items, [{ id, listId, title, status }]);
      assert.equal(inspected.omitted, 3);
      assert.equal(compare("audit").counts.todos, 4);
      const path = compare("trace", "--target", "outline").items;
      assert.deepEqual(path.map(node => node.todo.id), ["report", "draft", "outline"]);
      assert.equal(path[2].todo.dueAtMs, "9007199254740993");
      assert.deepEqual(compare("impact", "--target", "report").items, path.slice(1));
      const edit = { op: "setStatus", todoId: "outline", status: "done" };
      const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
      const result = compare("preview", "--set", canonical(edit));
      assert.deepEqual(result.diff, next.diff);
      assert.deepEqual(result.audit, run(["audit", "-"], next.state));
      assert.equal(result.audit.counts.done, 1);
      const move = { op: "moveTodo", todoId: "report", listId: "project" };
      const moved = kit.apply({ state, baseTx: state.tx, ctx, edits: [move] });
      const movePreview = compare("preview", "--set", canonical(move));
      assert.deepEqual(movePreview.diff, moved.diff);
      assert.deepEqual(movePreview.audit, run(["audit", "-"], moved.state));
      assert.equal(moved.diff.changedInputs.length, 3);
      run(["audit", "-"], { ...state, todos: [{}] }, 2);
      run(["trace", "-", "--target", "missing"], state, 2);

      const list = { op: "upsertList", list: { id: listId, name: listId } };
      const dated = { dueAtMs: "1767225600000" };
      const recurring = mutate(kit, [list, create("r1", { ...dated,
        recurrence: { kind: "daily", interval: "1", mode: "from_completion" } })]);
      const clockMs = "1767312000000";
      const done = { op: "setStatus", todoId: "r1", status: "done" };
      const candidate = kit.apply({ state: recurring, baseTx: recurring.tx, ctx: { ...ctx, clockMs }, edits: [done] });
      assert.equal(candidate.state.todos.find(todo => todo.id === "r1").completedAtMs, "1767312000000");
      assert.equal(candidate.state.todos.find(todo => todo.recurringFromId === "r1").dueAtMs, "1767398400000");
      const preview = run(["preview", save("todos.json", recurring), "--set", canonical(done), "--time", clockMs], "");
      assert.deepEqual(preview.diff, candidate.diff);
      assert.equal(preview.audit.digest, hash(candidate.state));
      assert.equal(run(["audit", "-", "--time", clockMs], recurring).counts.total, 0);
      assert.deepEqual(run(["impact", "-", "--target", "r1", "--time", clockMs], recurring).items, []);

      const { text, losses } = exportVtodo(mutate(kit, [list, create("r1", dated)]));
      assert.deepEqual(losses, []);
      const tasks = save("tasks.ics", Buffer.from(text));
      const inspectedTasks = run(["inspect", tasks], "");
      assert.equal(inspectedTasks.summary, "todos · VTODO import");
      assert.deepEqual(inspectedTasks.items, [{ id: "r1", listId, title: "r1", status: "open" }]);
      assert.deepEqual(inspectedTasks.losses, []);
      assert.equal(run(["audit", tasks, "--kind", "ics"], "").counts.total, 0);
      const folded = text.replace("BEGIN:VTODO", "BEGIN:VT\r\n ODO");
      assert.deepEqual(run(["inspect", "-"], folded), inspectedTasks);
      const unsupported = text.replace("END:VTODO", "X-UNKNOWN:test\r\nEND:VTODO");
      const refusal = run(["inspect", "-"], unsupported, 2);
      assert.equal(refusal.summary, "LossyConversion");
      assert.match(refusal.items[0].detail, /X-UNKNOWN/);
      const partial = run(["inspect", "-", "--partial"], unsupported);
      assert.equal(partial.severity, "warning");
      assert.deepEqual(partial.losses, refusal.items);
    }
    if (group === "commitments") {
      const kit = createCommitments({ wasm: load(commitmentsWasmUrl) });
      const agreementId = "po";
      const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [
        { action: "offer", agreementId, currency: "USD", counterpartyId: "vendor",
          lines: [{ lineId: "a", direction: "inbound", itemRef: "bolt", unit: "ea", qtyOffered: "1", unitPriceMinor: "20" }] },
        { action: "commit", agreementId },
        { action: "claim", agreementId, id: "bill", lines: [{ lineId: "a", qty: "1", amountMinor: "20" }] },
      ] });
      const query = canonical({ claimId: "bill" });
      assert.equal(run(["inspect", "-"], state).items[0].backlog, "20");
      assert.equal(run(["audit", "-"], { ...state, events: [{}] }, 2).severity, "error");
      assert.equal(run(["trace", "-", "--target", "po"], state).counts.total, 3);
      assert.equal(run(["impact", "-", "--target", "po"], state).items[0].unclaimedPerformance, "-1");
      assert.equal(run(["audit", "-", "--query", query], state, 2).items[0].compliance.performance, false);
      const edit = { action: "fulfill", agreementId, id: "r", lines: [{ lineId: "a", qty: "1" }] };
      const clockMs = "1767312000000";
      const result = run(["preview", save("po", state), "--set", canonical(edit), "--query", query, "--time", clockMs], "");
      const candidate = kit.preview({ state, baseTx: state.tx, ctx: { ...ctx, clockMs }, edits: [edit] });
      assert.equal(result.audit.ok, true);
      assert.equal(result.audit.digest, hash(candidate.state));
      assert.equal(candidate.state.events.at(-1).clockMs, clockMs);
      assert.equal(result.diff.tx, "2");
      const clean = run(["audit", "-"], candidate.state);
      assert.equal(clean.counts.events, 4);
      assert.equal(clean.counts.total, 0);
      assert.deepEqual(clean.items, []);
    }
    if (group === "inputs") {
      const pins = save("unused.json", {});
      for (const [kind, input, value, refusal] of [
        ["history", { times: ["0", "1"], cutoff: "0" }, { count: 1 }, "Expected inspect"],
        ["timetravel", { positionMs: "0", elapsedMs: "1", numerator: "1", denominator: "3", remainder: "0" },
          { positionMs: "0", remainder: "1" }, "--at selects history; use --time for UTC"],
        ["palette", { value: "#ff0", background: "#fff" }, { contrastMilli: 1073, family: "yellow", rgba: 4294902015 },
          "--at selects history; use --time for UTC"],
      ]) {
        const args = ["inspect", "-", "--kind", kind];
        const report = run(args, input);
        assert.deepEqual(report.items, [value]);
        assert.equal(report.digest, hash(value));
        check([...args, "--at", "0", "--pins", pins], input, 1, { summary: refusal });
        check([...args, "--partial"], input, 1, { summary: "--partial requires CSV, XLSX, PPTX, DOCX, ICS or n8n" });
      }
      const missing = join(dir, "absent");
      check(["inspect", missing], "", 1, { summary: `I/O ENOENT: ${missing}` });
      check(["inspect", missing], "", 1, `error: I/O ENOENT: ${missing}\n`, true);
      assert.match(run(["inspct", missing], "", 1).summary, /^Unknown command "inspct"\. Valid commands: .*inspect.*audit.*skill$/);
      const kinds = run(["--help"], "").items.find(row => row.verb === "--kind").description;
      assert.match(kinds, /^Valid kinds: .*calendar, .*sheet\.csv, .*todos, .*xlsx$/);
      assert.equal(run(["inspect", missing, "--kind", "todo"], "", 1).summary, `Unknown --kind "todo". ${kinds}`);
      const read = await (await book("42")).snapshot();
      for (const wrapper of [read, { state: read.state, head: read.revision }]) {
        check(["inspect", "-"], wrapper, 1, { summary: "Expected a snapshot, not a host.read() envelope; pass the .state object" });
      }
      check(["trace", "-"], "", 1, "error: Use --target with trace, impact or lineage\n", true);
      check(["inspect", "-"], Buffer.from([255]), 1, { summary: "Expected UTF-8" });
      check(["inspect", "-"], '{"a":1,"\\u0061":2}', 1, { summary: "Duplicate JSON key" });
      check(["inspect", "-"], '{"a":1.00000000000000001}', 1, { summary: "Expected integer JSON numbers" });
      check(["audit", "-"], Buffer.from("PK\x03\x04"), 2, { summary: "InvalidZip" });
      check(["inspect", "-", "--limit", "0"], "", 1, { summary: "Expected integer 1..256" });
      const large = save("large", {});
      truncateSync(large, 32 * 1024 * 1024 + 1);
      check(["inspect", large], "", 1, { summary: "Input exceeds 32 MiB" });
    }
    if (group === "pdf") {
      const pdf = createPdf({ wasm: load(pdfWasmUrl) });
      const document = { kind: "layout", blocks: [{ kind: "text", text: "Quarterly review" }] };
      const file = save("report.json", document);
      const out = join(dir, "report.pdf");
      const result = pdf.render(document);
      const counts = { pages: result.pages, bytes: result.bytes.length, total: 0 };
      check(["inspect", "-"], document, 0, { summary: "pdf · inspect", digest: hash(document), counts });
      const verify = bytes => () => {
        assert.deepEqual(readFileSync(out), Buffer.from(bytes));
        rmSync(out);
      };
      const report = run(["render", file, "--out", out], "", 0, verify(result.bytes));
      assert.equal(report.digest, hash(document));
      assert.deepEqual(report.counts, counts);
      check(["render", file], "", 1, { summary: "Use render with --out NEW_FILE" });
      check(["render", file, "--out", file], "", 1, { summary: "I/O EEXIST" });
      assert.equal(readFileSync(file, "utf8"), canonical(document));
      run(["render", "-", "--out", out], { ...document, blocks: [{ kind: "unknown" }] }, 2);
      assert.throws(() => readFileSync(out), { code: "ENOENT" });
      const host = await book("42", "=A1+1");
      const { state } = await host.snapshot();
      const sheetPdf = pdf.render({ kind: "sheet", snapshot: state });
      const inspected = run(["inspect", "-", "--kind", "pdf"], state);
      const pins = save("pins.json", { start: await host.pin("0"), end: await host.pin() });
      const render = ["render", "-", "--at", "1", "--pins", pins, "--out", out];
      const slice = await host.slice("0");
      const historical = run(render, slice, 0, verify(sheetPdf.bytes));
      assert.deepEqual(historical.counts, inspected.counts);
      assert.equal(historical.digest, hash(state));
      slice.tail[0].operation = "{}";
      run(render, slice, 2);
      assert.throws(() => readFileSync(out), { code: "ENOENT" });
    }
    if (group === "sheet") {
      const inputs = ["=1/0", "=A0", "=missing", '="x"+1', "=NA()", "=F1"];
      const { state } = await (await book(...inputs)).snapshot();
      const errors = ["#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#N/A", "#CIRC!"];
      const items = errors.map((error, i) => ({ error, input: inputs[i], cell: `Sheet1!${"ABCDEF"[i]}1`, cycle: i === 5 ? 1 : null }));
      const result = { summary: "sheet · recalculated", counts: { total: 6, errors: 6, cycles: 1, cells: 6 }, items, digest: hash(state) };
      check(["audit", "-"], state, 2, result);
      const bytes = Buffer.from(createXlsxCodec(load(xlsxWasmUrl)).export(state));
      check(["audit", "-", "--skip", "1", "--limit", "2"], bytes, 2, { ...result, items: items.slice(1, 3), omitted: 4 });
      const payload = Buffer.alloc(46 + "word/document.xml".length);
      payload.writeUInt32LE(0x02014b50);
      payload.writeUInt16LE("word/document.xml".length, 28);
      payload.write("word/document.xml", 46);
      const withDecoy = withStoredPart(bytes, payload);
      const probe = ["audit", "-", "--limit", "2"];
      const baseline = run(probe, bytes, 2);
      assert.deepEqual(run(probe, withDecoy, 2), baseline);
      assert.deepEqual(run([...probe, "--kind", "xlsx"], withDecoy, 2), baseline);
      check(["trace", "-", "--target", "A1", "--kind", "docx"], withDecoy, 1, { summary: "DOCX supports inspect and audit only" });
      state.cells[0].value = ["blank"];
      check(["audit", "-"], state, 2, { ...result, digest: hash(state) });
      const staticCycle = ["=IF(FALSE,B1,2)", "=A1", "={1,#N/A}"];
      const { state: cycleAndSpill } = await (await book(...staticCycle)).snapshot();
      check(["audit", "-"], cycleAndSpill, 2, {
        summary: result.summary, counts: { total: 3, errors: 3, cycles: 1, cells: 4 }, digest: hash(cycleAndSpill),
        items: [
          { cell: "Sheet1!A1", input: staticCycle[0], error: "#CIRC!", cycle: 1 },
          { cell: "Sheet1!B1", input: staticCycle[1], error: "#CIRC!", cycle: 1 },
          { cell: "Sheet1!D1", input: null, error: "#N/A", cycle: null },
        ],
      });
      check(["audit", "-"], { ...cycleAndSpill, calcTx: "01" }, 2, { summary: "InvalidRequest" });
      const long = "x".repeat(30_000);
      const large = { ...cycleAndSpill, cells: [...cycleAndSpill.cells, ...Array.from({ length: 36 }, (_, i) => ({
        sheetId: 1, row: i + 2, col: 1, input: long, value: ["text", long], kind: "literal", anchor: null,
      }))] };
      const fallback = run(["audit", "-"], large, 2);
      const compact = run(["audit", "-"], cycleAndSpill, 2);
      assert.deepEqual(fallback, { ...compact, digest: hash(large), counts: { ...compact.counts, cells: 40 } });
      const stale = readFileSync(new URL("./uncached.xlsx", import.meta.url));
      const imported = createXlsxCodec(load(xlsxWasmUrl)).import(stale, ctx, { partial: true });
      check(["audit", "-"], stale, 2, { summary: "Missing or stale XLSX formula caches; use --partial to recalculate" });
      check(["audit", "-", "--partial"], stale, 0, { summary: result.summary, severity: "warning",
        digest: hash(imported.snapshot),
        counts: { cells: 2, cycles: 0, errors: 0, total: 0 },
        losses: imported.losses ?? [{ count: 1, examples: ["Sheet1!B1"], reason: "Missing or stale caches recalculated" }] });
      const dynamic = readFileSync(new URL("./uncached-offset.xlsx", import.meta.url));
      for (const verb of ["trace", "impact"]) {
        const report = run([verb, "-", "--target", verb === "trace" ? "B1" : "A1", "--partial"], dynamic);
        assert.equal(report.severity, "warning");
        assert.equal(report.losses.length, 2);
        assert.deepEqual(report.losses[1], { cells: 1, reason: "Dynamic or scoped references are approximate" });
        assert.equal(report.items.find(row => row.cell === "Sheet1!B1").value[1], "4000000000000000");
      }
    }
    if (group === "walk") {
      const host = await book("2", "=6/$A$1", "=SUM(B1:B1)");
      const { state, revision } = await host.snapshot();
      const digest = revision.digest;
      const file = save("sheet.json", state);
      check(["inspect", file, "--kind", "calendar"], "", 1, { summary: "Unrecognized input or --kind mismatch" });
      check(["inspect", file, "--kind", "sheet"], "", 0, `ok: sheet · tx 1\nsha256 ${digest}\nsheets=1  cells=3  formulas=2  names=0  total=1\nname    sheetId  rows  columns  cells\nSheet1  1        1     3        3\n`, true);
      const a = "Sheet1!A1", b = "Sheet1!B1", c = "Sheet1!C1";
      const counts = { direct: 1, total: 3 };
      check(["trace", file, "--cell", "C1", "--depth", "1"], "", 0, { summary: `sheet · static trace ${c}`,
        digest, counts, omitted: 1, items: [
          { cell: c, distance: 0, from: null, input: "=SUM(B1:B1)", value: ["number", "4008000000000000"], dependencies: [b] },
          { cell: b, distance: 1, from: c, input: "=6/$A$1", value: ["number", "4008000000000000"], dependencies: [a] },
        ] });
      check(["impact", "-", "--target", "A1"], state, 0, { summary: `sheet · static impact ${a}`,
        digest, counts: { ...counts, total: 2 }, items: [
          { cell: b, from: a, distance: 1, input: "=6/$A$1", value: ["number", "4008000000000000"] },
          { cell: c, from: b, distance: 2, input: "=SUM(B1:B1)", value: ["number", "4008000000000000"] },
        ] });
      const { state: after, diff } = host.kit.apply({ state, ctx, baseTx: "1", edits: [set("0", 0)] });
      check(["preview", file, "--set", "A1=0"], "", 2, { summary: `sheet · preview ${a}`, digest,
        diff, audit: run(["audit", "-"], after, 2),
        counts: { total: 3, affected: 3, newErrors: 2 }, items: [a, b, c].map((cell, i) => ({
          cell, before: state.cells[i], after: after.cells[i],
        })) });
      assert.equal(readFileSync(file, "utf8"), canonical(state));
      const named = createWorkbook({ module: sheet, sampleContext: () => ctx });
      await named.create({ requestId: "new", names: [{ name: "Rate", formula: "='Tax Table'!A1" }] });
      await named.apply({ requestId: "values", baseTx: "0", edits: [
        { op: "addSheet", sheetId: 4, name: "Tax Table" }, { ...set("5", 0), sheetId: 4 },
        set('=Rate+LEN("B1")+1E3', 0),
      ] });
      const { state: multi } = await named.snapshot();
      check(["trace", "-", "--cell", "A1"], multi, 0, { summary: `sheet · static trace ${a}`, digest: hash(multi),
        counts: { direct: 1, total: 2 }, items: [
          { cell: a, distance: 0, from: null, input: '=Rate+LEN("B1")+1E3', value: ["number", "408f780000000000"], dependencies: ["'Tax Table'!A1"] },
          { cell: "'Tax Table'!A1", distance: 1, from: a, input: "5", value: ["number", "4014000000000000"], dependencies: [] },
        ] });
    }
    if (group === "ledger") {
      const ledger = createLedger({ wasm: load(ledgerWasmUrl) });
      const currency = "USD";
      const state = mutate(ledger, [
        { op: "createAccount", id: "cash", kind: "asset", currency },
        { op: "createAccount", id: "sales", kind: "income", currency },
        { op: "post", id: "post", date: "2026-01-01", lines: [
          { accountId: "cash", side: "debit", currency, amount: "50" },
          { accountId: "sales", side: "credit", currency, amount: "50" },
        ] },
        { op: "closePeriod", through: "2026-01-01" },
        { op: "reverse", id: "undo", entryId: "post", date: "2026-01-02" },
      ]);
      check(["audit", "-"], state, 0, { summary: "ledger · tx 1", digest: hash(state),
        items: [{ currency, debits: "100", credits: "100" }],
        counts: { total: 1, entries: 2, accounts: 2, locks: 1, reversals: 1, imbalances: 0 } });
      assert.equal(run(["trace", "-", "--target", "cash"], state).items[1].reversedBy, "undo");
      assert.equal(run(["impact", "-", "--target", "post"], state).items.filter(i => i.balance).length, 2);
      assert.equal(run(["inspect", "-"], state).counts.reversals, 1);
      const preview = run(["preview", save("ledger", state), "--set", '{"op":"closePeriod","through":"2026-02-01"}'], "");
      assert.equal(preview.audit.counts.locks, 2);
      assert.equal(preview.diff.tx, "2");
      const invalid = { op: "post", ...state.entries[0], date: "2026-02-01", id: "more" };
      invalid.lines = [{ ...invalid.lines[0], amount: "52" }, invalid.lines[1]];
      check(["preview", "-", "--set", canonical(invalid)], state, 2,
        { summary: "UnbalancedEntry", items: [{ editIndex: 0 }], counts: { total: 1 } });
      const broken = structuredClone(state);
      broken.entries[1].date = "2026-01-01";
      check(["audit", "-"], broken, 2, { summary: "PeriodClosed" });
      broken.entries[1].date = "2026-01-02";
      broken.entries[1].lines[0].amount = "99";
      check(["audit", "-"], broken, 2, { summary: "InvalidReversal" });
      state.entries[0].lines[0].amount = "51";
      check(["audit", "-"], state, 2, { summary: "UnbalancedEntry" });
    }
    if (group === "calendar") {
      const kit = createCalendar(load(calendarWasmUrl));
      const start = localDateTime({ year: 2024, month: 3, day: 10 }, 2, 30);
      const zone = "America/Chicago";
      const bytes = "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a6966320000000000000000000000000000000000000000000000000000000000000400000002000000080000000065badf000000000065ed68800000000067271f70000000006774858000010000ffffaba00004ffffb9b0010043445400435354000a0a";
      const create = { op: "createCalendar", calendar: { id: "room", name: "Room" } };
      const event = id => ({ op: "upsertEvent", event: calendarEvent({ id, calendarId: "room", zone, start, durationMs: "60000", gap: "shift" }) });
      const state = mutate(kit, [create, { op: "registerZone", zone: { id: zone, source: { mode: "tzif", bytes } } }, event("a"), event("b")]);
      const at = "2024-03-10T00:00:00Z";
      const startMs = String(Date.parse("2024-03-10T08:30:00Z"));
      run(["audit", "-", "--at", at], state, 1);
      assert.equal(run(["inspect", "-"], state).counts.events, 2);
      assert.equal(run(["trace", "-", "--target", "a"], state).items[0].reason, "shifted");
      assert.equal(run(["impact", "-", "--time", at, "--target", "room"], state).counts.conflicts, 1);
      check(["audit", "-", "--time", at], state, 2, { summary: `calendar · 24h from ${Date.parse(at)}`, digest: hash(state),
        counts: { occurrences: 2, shifts: 2, conflicts: 1, total: 3 }, items: [
          ...["a", "b"].map(eventId => ({ reason: "shifted", eventId, startMs, recurrenceId: start })),
          { calendarId: "room", eventId: "a", otherEventId: "b", recurrenceId: start, otherRecurrenceId: start,
            soft: false, reason: "conflict", startMs, endMs: String(+startMs + 60000) },
        ] });
      const proposal = kit.dryRunProposal({ state, startMs: String(Date.parse(at)), endMs: String(Date.parse(at) + 86400000),
        edits: [{ op: "deleteEvent", eventId: "a" }] });
      check(["preview", "-", "--time", at, "--set", '{"op":"deleteEvent","eventId":"a"}'], state, 2, {
        diff: proposal.diff, audit: run(["audit", "-", "--time", at], proposal.state, 2),
        summary: `calendar · preview 24h from ${Date.parse(at)}`, digest: hash(state),
        counts: { affected: 1, newConflicts: 0, resolvedConflicts: 1, newShifts: 0, total: 1 },
        items: [{ id: "a", before: state.events[0], after: null }],
      });
      const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:a", "DTSTART:20240310T083000Z",
        "SUMMARY:Team", "END:VEVENT", "END:VCALENDAR"];
      check(["inspect", "-"], lines.join("\r\n"), 0, { summary: "calendar · ICS components", digest: hash(lines),
        counts: { events: 1, zones: 0, total: 1 }, items: [{ uid: "a", start: "20240310T083000Z", title: "Team", end: null, rule: null }] });
      check(["inspect", save("snapshot.ics", state)], "", 1, { summary: "Expected VCALENDAR" });
      const feed = lines.join("\n").replace("SUMMARY:Team", "DURATION:PT1H\nSUMMARY:Te\n am");
      assert.equal(run(["inspect", "-", "--kind", "ics"], feed).items[0].title, "Team");
      const imported = run(["audit", "-"], feed);
      assert.equal(imported.items[0].durationMs, "3600000");
      assert.deepEqual(imported.losses, []);
      const eventAndTask = feed.replace("END:VCALENDAR", "BEGIN:VTODO\nUID:task\nEND:VTODO\nEND:VCALENDAR");
      assert.equal(run(["inspect", "-"], eventAndTask, 2).summary, "InvalidIcs");
      const partialEvent = run(["inspect", "-", "--partial"], eventAndTask);
      assert.equal(partialEvent.summary, "calendar · ICS import");
      assert.deepEqual(partialEvent.items, imported.items);
      assert.match(partialEvent.losses[0].detail, /VTODO/);
      for (const bad of [
        feed.replace("20240310", "20240230"), feed.replace("PT1H", "PT0S"),
        feed.replace("UID:a", "UID:a\nUID:b"), feed.replace("UID:a", "UID:a\nRRULE:invalid"),
        feed.replace("BEGIN:VEVENT", "BEGIN;X=1:VEVENT"), feed.replace("END:VEVENT", "END:VTODO"),
        feed.replace("VERSION:2.0", "VERSION:2.0\nVERSION:2.0"), feed.replace("SUMMARY:Te", "SUMMARY:Te\u0001"),
        [...lines.slice(0, -1), ...lines.slice(2)].join("\n"),
      ]) assert.equal(run(["inspect", "-"], bad, 2).summary, "InvalidIcs");
      check(["inspect", "-"], "BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR", 1, { summary: "Expected an iCalendar component" });
      const mixed = feed.replace("END:VCALENDAR", "BEGIN:VEVENT\nUID:b\nDTSTART:bad\nEND:VEVENT\nEND:VCALENDAR");
      for (const verb of ["inspect", "audit"]) {
        assert.equal(run([verb, "-"], mixed, 2).summary, "InvalidIcs");
        const partial = run([verb, "-", "--partial"], mixed);
        assert.deepEqual(partial.items, imported.items);
        assert.deepEqual(partial.losses.map(loss => [loss.code, loss.location]), [["InvalidDate", "/lines/12"]]);
      }
    }
    if (group === "workflow") {
      const kit = createWorkflow({ wasm: load(workflowWasmUrl) });
      const sla = { durationMs: 1000, escalationTargets: ["ops"] };
      const blueprint = { id: "order", states: [{ id: "new", kind: "initial", sla }, { id: "done", kind: "terminal" }],
        transitions: [{ id: "finish", from: "new", to: "done" }] };
      const state = mutate(kit, [{ op: "start", id: "a", atUtc: 0, requester: "buyer" }], kit.init({ ctx, blueprint }));
      check(["audit", "-"], state, 1, { summary: "Workflow audit, impact and preview require --time UTC" });
      assert.equal(run(["inspect", "-"], state).counts.instances, 1);
      assert.equal(run(["impact", "-", "--target", "finish", "--time", "2000"], state).items[0].sla.status, "breached");
      const edit = { op: "advance", id: "a", event: { key: "done", transition: "finish", actor: "buyer", cause: "event", atUtc: 1 } };
      const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
      const traced = run(["trace", "-", "--target", "done"], next.state);
      assert.equal(traced.items[0].transition.id, "finish");
      assert.deepEqual(run(["preview", save("workflow", state), "--set", canonical(edit), "--time", "2000"], "").diff, next.diff);
      check(["audit", "-", "--time", "2000"], state, 2, { summary: "workflow · tx 1", digest: hash(state),
        counts: { total: 1, breaches: 1, warnings: 0 }, items: [{ id: "a", state: "new", deadlineUtc: 1000,
          elapsedMs: 2000, escalationTargets: ["ops"], status: "breached" }] });
    }
    if (group === "doc") {
      const kit = createDoc({ wasm: load(docWasmUrl) });
      const sourceRev = { tx: "1", engine: "mayotray.ledger/1", digest: "a".repeat(64) };
      const slot = { slotKey: "net", sourceDoc: "ledger", sourceRev, value: { kind: "i64Decimal", value: "55" } };
      const part = { kind: "slot", slot: { slotKey: "net", expected: "i64" } };
      const state = mutate(kit, [{ op: "setTemplate", root: { kind: "document", title: "Close" },
        nodes: [{ id: "s", kind: "section", title: "Sales", blocks: [{ id: "p", kind: "paragraph", rows: [[part]] }] }] },
      { op: "bind", slot }]);
      check(["audit", "-"], state, 0, { summary: "doc · tx 1", digest: hash(state),
        counts: { nodes: 1, slots: 1, total: 1, fallbacks: 0 },
        items: [{ node: "s", block: "p", fallback: false, sourceRev, slotKey: "net", sourceDoc: "ledger" }] });
      assert.equal(run(["inspect", "-"], state).counts.slots, 1);
      assert.deepEqual(run(["trace", "-", "--target", "net"], state).items.at(-1).sourceRev, sourceRev);
      assert.deepEqual(run(["impact", "-", "--target", "net"], state).items, [{ node: "s", block: "p" }]);
      const unbind = ["--set", '{"op":"unbind","slotKey":"net"}'];
      assert.equal(run(["preview", save("doc", state), ...unbind], "", 2).summary, "UnboundSlot");
      const withFallback = structuredClone(state);
      withFallback.doc_nodes[0].blocks[0].rows[0][0].slot.fallback = { kind: "i64Decimal", value: "0" };
      const result = run(["preview", save("fallback", withFallback), ...unbind], "");
      assert.equal(result.diff.tx, "2");
      assert.equal(result.audit.counts.fallbacks, 1);
      assert.equal(result.audit.severity, "warning");
      const codec = createDocxCodec({ wasm: loadDocxWasm() });
      const bytes = Buffer.from(codec.export(state).bytes);
      const file = save("close.docx", bytes);
      assert.deepEqual(run(["inspect", file], ""), run(["inspect", "-"], state));
      assert.deepEqual(run(["audit", "-", "--kind", "docx"], bytes), run(["audit", "-"], state));
      check(["inspect", "-", "--kind", "pptx"], bytes, 2, { summary: "Unsupported" });
      run(["trace", "-", "--target", "net"], bytes, 1);
      run(["inspect", "-", "--partial"], state, 1);
      check(["audit", "-", "--kind", "docx", "--partial"], bytes.subarray(0, 4), 2, { summary: "InvalidZip" });
      const withLogo = structuredClone(state);
      withLogo.doc_nodes[0].blocks.push({ id: "logo", kind: "asset_ref", rows: [[{ kind: "literal", text: "brand:logo" }]] });
      const partial = codec.export(withLogo, { partial: true });
      const draft = Buffer.from(partial.bytes);
      assert.ok(partial.losses.length > 0);
      for (const verb of ["inspect", "audit"]) {
        check([verb, "-"], draft, 2, { summary: "Unsupported" });
        const report = run([verb, "-", "--partial", "--skip", "1"], draft);
        assert.equal(report.digest, hash(withLogo));
        assert.equal(report.severity, "warning");
        assert.deepEqual(report.losses, partial.losses);
      }
      state.doc_slots[0].value = { kind: "errorCode", value: "#DIV/0!" };
      check(["audit", "-"], state, 2, { summary: "ErrorValueBlocked", counts: { total: 1 },
        items: [{ errorCode: "#DIV/0!", location: { nodeId: "s", blockId: "p", slotKey: "net" } }] });
    }
    if (group === "diagram") {
      const kit = createDiagram({ wasm: load(diagramWasmUrl) });
      const state = mutate(kit, [
        ...["a", "b", "c"].map((nodeId, i) => ({ op: "addNode", node: { nodeId, label: nodeId },
          at: { x: 100 + 400 * i, y: 100 } })),
        ...["ab", "bc"].map(edgeId => ({ op: "connect", edge: { edgeId, from: edgeId[0], to: edgeId[1] } })),
      ]);
      const page = run(["inspect", "-", "--kind", "diagram", "--skip", "3", "--limit", "1"], state);
      assert.deepEqual(page.counts, { nodes: 3, edges: 2, groups: 0, total: 5 });
      assert.deepEqual(page.items, [{ kind: "edge", edge: state.edges[0] }]);
      assert.equal(page.omitted, 4);
      assert.equal(run(["audit", "-"], state).digest, hash(state));
      run(["audit", "-"], { ...state, edges: state.edges.toReversed() }, 2);
      const keys = report => report.items.map(item => item[item.kind][`${item.kind}Id`]);
      assert.deepEqual(keys(run(["trace", "-", "--target", "node/c"], state)), ["a", "b", "c", "ab", "bc"]);
      assert.deepEqual(keys(run(["impact", "-", "--target", "a"], state)), ["b", "c", "ab", "bc"]);
      assert.deepEqual(keys(run(["impact", "-", "--target", "edge/ab"], state)), ["b", "c", "bc"]);
      run(["trace", "-", "--target", "edge/"], state, 1);
      assert.equal(run(["impact", "-", "--target", "missing"], state, 2).summary, "NotFound");
      const edit = { op: "disconnect", edgeId: "bc" };
      const report = run(["preview", save("diagram", state), "--set", canonical(edit)], "");
      const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
      assert.deepEqual(report.diff, next.diff);
      assert.equal(report.digest, hash(state));
      assert.equal(report.audit.digest, hash(next.state));
      assert.equal(report.audit.counts.edges, 1);
      const grouped = mutate(kit, [
        ...["a", "b"].map(nodeId => ({ op: "addNode", node: { nodeId, label: nodeId } })),
        { op: "group", group: { groupId: "pair", label: "Pair", nodeIds: ["a", "b"] } },
      ]);
      assert.deepEqual(keys(run(["trace", "-", "--target", "group/pair"], grouped)), ["a", "b", "pair"]);
    }
    if (group === "graph") {
      const kit = createGraph({ wasm: load(graphWasmUrl) });
      const state = mutate(kit, [...["a", "b", "c"].map(id => ({ op: "addNode", node: { id, kind: "asset" } })),
        ...["ab", "bc"].map(id => ({ op: "addEdge", edge: { id, from: id[0], to: id[1], kind: "feeds" } }))]);
      assert.equal(run(["inspect", "-"], state).counts.edges, 2);
      assert.equal(run(["audit", "-"], state).counts.nodes, 3);
      assert.equal(run(["trace", "-", "--target", "c"], state).items.find(i => i.root).nodeId, "a");
      assert.equal(run(["preview", save("graph", state), "--set", '{"op":"deleteEdge","id":"ab"}'], "").audit.counts.edges, 1);
      check(["impact", "-", "--target", "a"], state, 0, { summary: "graph · tx 1", digest: hash(state),
        counts: { total: 2, direct: 1 }, items: [
          { nodeId: "b", distance: 1, path: { nodes: ["a", "b"], edges: ["ab"] } },
          { nodeId: "c", distance: 2, path: { nodes: ["a", "b", "c"], edges: ["ab", "bc"] } },
        ] });
    }
    if (group === "proof") {
      const host = await book("4", "=A1*2");
      const start = await host.pin("0"), end = await host.pin(), slice = await host.slice("0");
      const args = ["verify", "-", "--pins", save("pins", { start, end })];
      const at = ["-", "--at", "1", "--pins", args.at(-1)];
      assert.equal(run(["audit", ...at], slice).counts.cells, 2);
      assert.equal(run(["trace", ...at, "--cell", "B1"], slice).items[1].cell, "Sheet1!A1");
      assert.equal(run(["impact", ...at, "--target", "A1"], slice).items[0].cell, "Sheet1!B1");
      const counts = { commits: 2, links: 0, uses: 0, total: 2 };
      const items = [{ doc: "book", engine: end.engine, start: "0", end: "1", commit: end.commitDigest }, { grade: "re-execute", tx: "1" }];
      const verified = { summary: "brain · re-executed", counts, items, digest: end.stateDigest };
      check(args, slice, 0, verified);
      const commits = [slice.anchor.commit, slice.tail[0].commit];
      check(args, { commits }, 0, { ...verified, summary: "brain · headers verified", items: [items[0], { grade: "headers", tx: "1" }] });
      check(args, { commits: [commits[0], commits[0]] }, 2, { summary: "Broken Commit Header chain" });
      check(["verify", "-"], slice, 1, { summary: "Supply trusted start and end pins with --pins FILE" });
      for (const pins of [{ start: end, end }, { start, end: start }]) {
        check(["verify", "-", "--pins", save("bad", pins)], slice, 2, { summary: "CorruptHistory" });
      }
      const tampered = structuredClone(slice);
      tampered.tail[0].commit.header.txMeta.actor = "intruder";
      check(args, tampered, 2, { summary: "CorruptHistory" });
      const kit = createLink(load(linkWasmUrl));
      const endpoint = doc => ({ doc, element: { named: { namespace: "reports", key: "net" } } });
      const state = kit.add(kit.init(), { id: "publish", enabled: true, mode: "push", transform: "",
        source: endpoint("book"), target: endpoint("deck") });
      const sourceRev = await host.head();
      const members = ["book", "deck"].map(doc => ({ doc, tx: "1", digest: sourceRev.digest }));
      const cut = { state, members };
      check(args, { slice, cut }, 2, { summary: "link · unsettled cut", digest: hash(cut),
        counts: { ...counts, links: 1, total: 4 }, items: [...items, { consistent: true, settled: false }, ...kit.checkCut(cut).blockers] });
      cut.state = kit.recordDelivery({ state, linkId: "publish", sourceRev, outcome: { kind: "applied", targetRev: sourceRev, targetTx: "1" } });
      check(args, { slice, cut }, 0, { ...verified, counts: { ...counts, links: 1, total: 3 }, items: [...items, { consistent: true, settled: true }] });
      check(["verify", "-", "--pins", save("cut-pin", { start, end, cutDigest: "a".repeat(64) })],
        { slice, cut }, 2, { summary: "Cut digest mismatch" });
      const { id, use } = await new UseLog().publish({ report: "board", inputPins: [{ ...end, doc: "deck" }] },
        () => ({ output: "report", builds: [end.buildDigest], checks: {} }));
      const bundle = { cut, uses: [{ id, use }] };
      check(["impact", "-", "--target", "book"], bundle, 0, { summary: "brain · potential impact of book", digest: hash(bundle),
        counts: { total: 2, documents: 1, artifacts: 1 }, items: [{ doc: "deck", from: "book" }, { id, report: "board", outputDigest: hash("report") }] });
      use.report = "changed";
      check(["impact", "-", "--target", "book"], bundle, 2, { summary: "CorruptUse" });
      const ledger = createDurableLedger({ wasm: load(ledgerWasmUrl), store: { doc: "sales", actor: "ops",
        brain: host.brain, storage: new MemoryStorage(), requireBuild: true, sampleContext: () => ctx, authorize: () => true } });
      await ledger.create({ requestId: "new" });
      await ledger.apply({ requestId: "write", baseTx: "0", edits: [{ op: "createAccount", id: "cash", kind: "asset", currency: "USD" }] });
      const ledgerEnd = await ledger.pin();
      check(["verify", "-", "--pins", save("ledger-pins", { start: await ledger.pin("0"), end: ledgerEnd })],
        await ledger.slice("0"), 0, { ...verified, digest: ledgerEnd.stateDigest,
          items: [{ ...items[0], doc: "sales", engine: ledgerEnd.engine, commit: ledgerEnd.commitDigest }, items[1]] });
    }
    assert.ok(captures > 0);
    return captures;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const groups = ["inputs", "sheet", "walk", "ledger", "calendar", "workflow", "doc", "diagram", "graph", "proof",
  "markdown",
  "rates",
  "todos",
  "commitments",
  "allocations", "records", "planning", "inventory", "history", "link", "palette", "timetravel", "measured", "emulate", "pipeline", "policy", "slides", "sql", "video", "config", "csv", "pdf"];
