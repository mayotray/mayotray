import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonical, run } from "@mayotray/host";

const root = resolve(import.meta.dirname, "../../..");
const calendar = "blood/mayotray_calendar";
const guest = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/calendar.wasm", import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(guest), []);
const buffers = { maxBuffer: 32 * 1024 * 1024 };
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "fixed" };
const frames = [];
function call(op, input) {
  const request = canonical({ op, v: 1, ...input });
  const response = new TextDecoder().decode(run(guest, new TextEncoder().encode(request), { entrypoint: "mayotray_run" }));
  const reply = JSON.parse(response);
  assert.equal(reply.ok, true, response.slice(0, 300));
  frames.push({ request, response });
  return reply.value;
}

const { state: initial } = call("init", { ctx });
const { state } = call("apply", { state: initial, baseTx: "0", ctx, edits: [
  { op: "createCalendar", calendar: { id: "home", name: "Home" } },
  { op: "upsertEvent", event: {
    busy: false, calendarId: "home", durationMs: "3600000", exdates: [], id: "light",
    overrides: [], policy: "reject", rdates: [], rrule: "FREQ=DAILY",
    solar: { at: "sunset", lat: "41.8781", lon: "-87.6298", offsetMinutes: -30 },
    start: { date: { year: 2027, month: 6, day: 21 }, hour: 17, minute: 30, second: 0, millisecond: 0 },
    state: { set: { porch: "on" } }, zone: "-05:00",
  } },
] });
const window = { startMs: "1813622400000", endMs: "1813633200000" };
call("activeAt", { state, sources: [], query: { instantMs: "1813627753000" } });
call("nextTransitions", { state, sources: [], query: { afterMs: window.startMs, untilMs: window.endMs } });
call("exportIcs", { state, window });
call("proposeSlots", { state, query: {
  ...window, durationMs: "2700000", stepMs: "1800000", meetingId: "sync",
  participants: [{ calendarId: "home", basePpm: 912345, hours: { startMinute: 0, endMinute: 480 },
    multipliers: { earlyEdge: 876543 } }],
} });

const places = [[41.8781, -87.6298, "-05:00"], [51.5074, -0.1278, "+01:00"], [22.5726, 88.3639, "+05:30"],
  [64.1466, -21.9426, "+00:00"], [69.6492, 18.9553, "+02:00"], [-0.1807, -78.4678, "-05:00"],
  [-33.8688, 151.2093, "+10:00"], [1.8721, -157.4278, "+14:00"]];
const times = places.flatMap(([lat, lon, zone]) => call("solarTimes", { state: initial, query: {
  date: { year: 2027, month: 1, day: 1 }, days: 365, lat: String(lat), lon: String(lon), zone,
} }));
const bytes = frames.map(frame => frame.response).join("\n");
if (process.argv.includes("--emit")) {
  process.stdout.write(bytes);
} else {
  const bun = execFileSync("bun", [import.meta.filename, "--emit"], buffers);
  assert(Buffer.from(bytes).equals(bun), "Bun response bytes differ");
  const cwd = mkdtempSync(join(tmpdir(), "mayotray-parity-"));
  try {
    for (const file of ["workspace.blood", "package.lock", "blood/mayotray_abi", calendar]) {
      cpSync(join(root, file), join(cwd, file), { recursive: true });
    }
    const checks = frames.map(({ request, response }, i) =>
      `test "calendar byte parity ${i}" { assert dispatch(r##"${request}"##) == r##"${response}"## }`);
    writeFileSync(join(cwd, calendar, "parity_tests.blood"), `namespace mayotray.calendar\n${checks.join("\n")}\n`);
    const blood = (...args) => execFileSync("blood", args, { cwd, stdio: "inherit" });
    blood("pkg", "fetch");
    blood("test", "mayotray.calendar", "--engine", "native", "-k", "calendar byte parity");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(`Native ${process.arch}, ${process.version}, Bun ${execFileSync("bun", ["--version"]).toString().trim()}: ` +
    `${frames.length} identical frames (${Buffer.byteLength(bytes)} bytes with separators).`);
  const rows = execFileSync("uv", ["run", join(import.meta.dirname, "solar-oracle.py")], buffers)
    .toString().trim().split("\n").map(line => JSON.parse(line));
  assert.equal(times.length, rows.length * 9);
  let polar = 0, maxMs = 0;
  for (const [i, time] of times.entries()) {
    const { date, lat, lon, offset, expected } = rows[Math.floor(i / 9)];
    assert.deepEqual([lat, lon, offset], places[Math.floor(i / (9 * 365))]);
    assert.deepEqual(time.date, date);
    if (time.none) {
      assert.equal(time.none, expected[time.at]);
      polar++;
    } else {
      const error = Math.abs(Number(time.instantMs) - Number(expected[time.at]));
      assert(error <= 60000, JSON.stringify({ time, lat, lon, expected }));
      maxMs = Math.max(maxMs, error);
    }
  }
  console.log(`Astral: ${times.length} events, ${polar} polar classifications, max error ${maxMs / 1000}s.`);
}
