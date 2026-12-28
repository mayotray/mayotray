import { canonical, run } from "@mayotray/host";
import { createWorkbook } from "@mayotray/sheet";

const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
const a1 = { sheetId: 1, row: 1, col: 1 };
const set = (row, col, input) => ({ op: "set", sheetId: 1, row, col, input });
const inputs = [
  ["2", "=SUM(A1:A2)"],
  ["=XLOOKUP(A1,{2,3},{3,5})"],
  ["=LET(n,B1,NPV(0,n,C1))"],
  [
    '=INDIRECT("A"&A1)', "=OFFSET(A1,A1-1,0)", '=NOW("America/New_York")',
    '=TODAY("America/Denver")', '=NOW("Australia/Lord_Howe")', '=NOW("bad/zone")',
    "=SEQUENCE(A1,2,10,2)", "", "=RAND()",
    '=IF(A1=2,IFERROR(INDIRECT("N1"),7),7)', "=IFERROR(N1,42)",
  ],
];
const clocks = [
  { clockMs: "1710052200000", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" },
  { clockMs: "1710055800000", seed: "9007199254740994", timeZone: "UTC", tzVersion: "2026e" },
];

function number(n) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, n);
  return ["number", view.getBigUint64(0).toString(16).padStart(16, "0")];
}

export async function replay(module, tier, cases) {
  const level = tiers.indexOf(tier);
  const book = createWorkbook({ module });
  const replies = [];
  const encode = new TextEncoder();
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function equal(actual, expected, label) {
    if (canonical(actual) !== canonical(expected)) {
      throw Error(`${tier} ${label}: got ${canonical(actual)}, expected ${canonical(expected)}`);
    }
  }
  function send(op, input = {}) {
    const bytes = run(module, encode.encode(canonical({ v: 1, op, ...input })));
    const reply = decode.decode(bytes);
    replies.push(reply);
    return JSON.parse(reply);
  }
  function call(op, input) {
    const reply = send(op, input);
    if (!reply.ok) throw Error(`${tier} ${op}: ${canonical(reply)}`);
    return reply.value;
  }

  equal(call("info"), { tier, abi: 1, engine: "mayotray.sheet/1", schema: 1, tzVersion: "2026e" }, "info");
  for (const line of cases.split("\n")) {
    const { id, initial, prefixes } = JSON.parse(line);
    function observe(input, expected) {
      const reply = send(input.op, input);
      if (replies.at(-1) !== canonical(expected)) throw Error(`${tier} ${id} ${input.op} drift`);
      return reply;
    }
    let snapshot = observe(initial.request, initial.resp).value.state;
    for (const { request, expected } of prefixes) {
      const reply = observe({ ...request, state: snapshot }, expected.resp);
      if (reply.ok) snapshot = reply.value.state;
      equal(snapshot.tx, expected.headTx, id);
      observe({ op: "validate", state: snapshot }, { v: 1, ok: true, value: { tx: snapshot.tx } });
      observe({ op: "integrity", state: snapshot }, expected.integrity);
    }
  }
  let { state } = call("init", { ctx: clocks[0], names: [] });
  replies.push(await book.create({ requestId: "create", ctx: clocks[0] }));
  if (level < 3) {
    const edits = [set(1, 1, "42"), set(1, 2, inputs[level + 1][0])];
    equal(send("apply", { state, baseTx: "0", ctx: clocks[0], edits }), {
      v: 1, ok: false, code: "CapabilityNotInstalled", details: { editIndex: 1, requiredTier: tiers[level + 1] },
    }, "rollback");
  }
  const formulas = inputs.slice(0, level + 1).flat();
  const initial = formulas.map((input, i) => set(1, i + 1, input)).filter(edit => edit.input);
  initial.push(set(2, 1, "4"));
  for (const [i, ctx] of clocks.entries()) {
    const edits = i ? [set(1, 1, "3"), set(3, 1, "9")] : initial;
    const command = { baseTx: String(i), edits, ctx };
    const result = call("apply", { ...command, state });
    state = result.state;
    const tx = String(i + 1);
    equal(call("validate", { state }), { tx }, "validate");
    equal(call("integrity", { state }), { cycles: [] }, "integrity");
    const { rows } = call("read", { state, ...a1, height: 3, width: formulas.length });
    const expected = i ? [3, 7, 5, 12, 9, 9] : [2, 6, 3, 9, 4, 4];
    equal(rows[0].slice(0, 6), expected.slice(0, formulas.length).map(number), "dependencies");
    if (level === 3) {
      equal(rows[0].slice(6, 10), [
        number(45361 + (i ? 3.5 : 1.5) / 24), number(i ? 45361 : 45360),
        number(45361 + (i ? 18.5 : 17.5) / 24), ["error", "#VALUE!"],
      ], "local times across the New York DST gap");
      equal(rows.map(row => row.slice(10, 12)), [
        [number(10), number(12)], [number(14), number(16)], i ? [number(18), number(20)] : [["blank"], ["blank"]],
      ], "spill");
      equal(rows[0][12], ["number", i ? "3fe7fe0d72d91b92" : "3fd56fb5805f64fe"], "M5 keyed draw at M1");
      equal(rows[0].slice(13), i ? [number(7), number(7)] : [["error", "#CIRC!"], number(42)], "dynamic cycle");
    }
    const write = { requestId: `write-${i}`, ...command };
    const receipt = await book.apply(write);
    equal(await book.apply(write), receipt, "retry");
    equal((await book.snapshot()).state, state, "durable snapshot");
    equal(JSON.parse(receipt).value.changes, result.diff, "durable diff");
    replies.push(receipt);
  }
  return replies.join("\n") + "\n";
}
