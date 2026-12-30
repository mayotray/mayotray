import { createRequire } from "node:module";
import { HostError } from "@mayotray/host";
import { createWorkflow, type Blueprint, type Transition } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import {
  exportScxml, importScxml, WorkflowInterchangeError, type WorkflowInterchangeErrorCode,
} from "@mayotray/workflow/scxml";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, vi } from "vitest";
import { blueprint as purchase, ctx, event, id, submit } from "./purchase.js";

const ns = "http://www.w3.org/2005/07/scxml";
const edge = '<transition event="ship" target="done"/>';
const body = `<state id="ready">${edge}</state><final id="done"/>`;
const xml = (content = body, attrs = 'name="orders" initial="ready"') =>
  `<scxml xmlns="${ns}" version="1.0" ${attrs}>${content}</scxml>`;
const simple: Blueprint = {
  id: "orders",
  states: [{ id: "ready", kind: "initial" }, { id: "done", kind: "terminal" }],
  transitions: [{ id: "ship", from: "ready", to: "done" }],
};
const kit = createWorkflow({ wasm: loadWorkflowWasm() });
const withEdge = (change: Partial<Transition>): Blueprint =>
  ({ ...simple, transitions: [{ ...simple.transitions[0]!, ...change }] });

function refuses(action: () => unknown, code?: WorkflowInterchangeErrorCode) {
  expect(action).toThrow(expect.toSatisfy(error => error instanceof HostError &&
    error instanceof WorkflowInterchangeError && error.name === "WorkflowInterchangeError" &&
    (code === undefined || error.code === code) && typeof error.details.location === "string" &&
    typeof error.details.detail === "string"));
}

it("maps flat SCXML to a blueprint and re-exports stable, namespaced XML", () => {
  expect(importScxml(xml())).toEqual({ blueprint: simple, losses: [] });
  const output = exportScxml(simple);
  expect(output.losses).toEqual([]);
  expect(output.text).toContain(`<scxml xmlns="${ns}" version="1.0" name="orders" initial="ready">`);
  expect(output.text).toContain(edge);
  expect(importScxml(output.text).blueprint).toEqual(simple);
  expect(exportScxml(importScxml(output.text).blueprint)).toEqual(output);
  expect(importScxml(xml(body, "")).blueprint).toEqual({ ...simple, id: "workflow" });
  const prefixed = `\ufeff<?xml version='1.0' encoding='utf-8' standalone="yes"?>\r\n<!--before-->
    <s:scxml initial='ready' name='orders' version='1.0' xmlns:s='${ns}'>
      <s:final id='done'></s:final>
      <s:state id='ready'><!-- inside -->
        <s:transition type="external" target="done" event="sh&#x69;&#112;"></s:transition>
      </s:state>
    </s:scxml><!--after-->`;
  expect(importScxml(prefixed).blueprint).toEqual({ ...simple, states: [...simple.states].reverse() });
});

it("executes imported events, loops and exact guard refusals in workflow Wasm", () => {
  const { blueprint } = importScxml(xml(`
    <state id="draft"><transition event="submit" target="review"/></state>
    <state id="review">
      <transition event="review.again" target="review"/>
      <transition event="pay" target="paid"
        cond="_event.data.invoice !== undefined &amp;&amp; cents &gt;= 100000 &amp;&amp; currency == 'USD' &amp;&amp; verified === true"/>
    </state>
    <final id="paid"/>`, 'name="purchase"'));
  const { state } = kit.apply({ ...kit.init({ ctx, blueprint }), baseTx: "0", ctx, edits: [
    ...submit, { op: "advance", id, event: { ...event, key: "loop", transition: "review.again" } },
  ] });
  expect(state.instances[0]?.state).toBe("review");
  const pay = (fields: typeof event.fields) => kit.apply({ state, baseTx: state.tx, ctx,
    edits: [{ op: "advance", id, event: { ...event, fields: fields ?? [] } }] });
  expect(() => pay([])).toThrowError(expect.objectContaining({ code: "MissingField", details: { field: "invoice" } }));
  expect(() => pay([event.fields![0]!, { name: "cents", value: { kind: "integer", value: 99999 } }]))
    .toThrowError(expect.objectContaining({ code: "GuardFailed", details: { field: "cents" } }));
  const paid = pay(event.fields);
  expect(paid.state.instances[0]).toMatchObject({ state: "paid", log: [
    { transition: "submit" }, { transition: "review.again" }, { transition: "pay" },
  ] });
  expect(kit.validate({ state: paid.state })).toEqual({ tx: "2" });
  expect(importScxml(exportScxml(blueprint).text).blueprint).toEqual(blueprint);
});

it("round-trips required fields and every typed predicate without interpreting string values as markup or code", () => {
  const value = `&quot; ☀️𐀀\\"\n\r\t'</state><script>fail()</script> && true\u2028\u2029`;
  const chart = withEdge({ required: ["0", "ship-now", "a.b"], guards: [
    { field: "x.y", op: "eq", value: { kind: "string", value } },
    { field: "flag", op: "eq", value: { kind: "boolean", value: false } },
    ...(["lt", "lte", "eq", "gt", "gte"] as const).map((op, i) => ({
      field: `field-${i}`, op, value: { kind: "integer" as const, value: -Number.MAX_SAFE_INTEGER + i },
    })),
  ] });
  const { text } = exportScxml(chart);
  expect(text).toContain('datamodel="ecmascript"');
  expect(text).toContain("&amp;quot;");
  expect(text).toContain("&apos;&lt;/state&gt;&lt;script&gt;");
  expect(text).not.toContain("<script>");
  expect(importScxml(text)).toEqual({ blueprint: chart, losses: [] });
  const condition = "x&#9;===&#10;&#13;&quot;&#x20;&#xd7ff;&#xe000;&#xfffd;&#65536;&#x10ffff;&quot;";
  const decoded = importScxml(xml(body.replace("target=", `cond='${condition}' target=`)));
  expect(decoded.blueprint.transitions[0]!.guards?.[0]?.value.value).toBe(" \ud7ff\ue000\ufffd\u{10000}\u{10ffff}");
});

it("requires deliberate opt-in for data and executable omissions and reports their locations", () => {
  const source = xml(`<datamodel><data id="price" expr="0"/></datamodel>
    <state id="ready"><onentry><script><![CDATA[throw new Error()]]></script></onentry>
      <onexit><log expr="price"/></onexit>${edge}</state>
    <final id="done"><donedata><content>ignored &amp; not executed</content></donedata></final>`);
  for (const options of [undefined, {}, { partial: false }]) {
    refuses(() => importScxml(source, options), "LossyConversion");
    refuses(() => importScxml(xml(body.replace(edge, `<onentry/>${edge}`)), options), "LossyConversion");
    refuses(() => exportScxml(purchase, options), "LossyConversion");
  }
  const imported = importScxml(source, { partial: true });
  expect(imported.blueprint).toEqual(simple);
  expect(imported.losses.map(loss => [loss.code, loss.location])).toEqual([
    ["DataModel", "/scxml/datamodel"],
    ["ExecutableContent", "/scxml/state[@id='ready']/onentry[1]"],
    ["ExecutableContent", "/scxml/state[@id='ready']/onexit[1]"],
    ["DataModel", "/scxml/final[@id='done']/donedata[1]"],
  ]);
  const exported = exportScxml(purchase, { partial: true });
  expect(exported.losses.map(loss => [loss.code, loss.location])).toEqual([
    ["Sla", "states/review/sla"], ["Quorum", "transitions/pay/quorum"], ["Cancellation", "states/void/kind"],
  ]);
  expect(exportScxml(purchase, { partial: true })).toEqual(exported);
  const projected = importScxml(exported.text).blueprint;
  expect(projected.transitions[2]?.guards).toEqual(purchase.transitions[2]?.guards);
  expect(projected.transitions[2]?.required).toEqual(["invoice"]);
  expect(kit.init({ ctx, blueprint: projected }).state.blueprint).toEqual(projected);
  expect(exportScxml(withEdge({ quorum: { k: 1, roles: ["manager"] } }), { partial: true }).losses).toHaveLength(1);
});

it("refuses malformed XML, unbound or shadowed namespaces and malformed SCXML even in partial mode", () => {
  for (const source of [
    "", "<scxml/>", xml().replace(`xmlns="${ns}"`, ""), xml().replace(ns, `${ns}/`), xml().replace("1.0", "1.1"),
    xml() + xml(), xml() + "junk", `<?other?>${xml()}`, `<?xml version="1.1"?>${xml()}`, "<!-- -- -->" + xml(),
    xml().replace("</state>", "</final>"), xml().replace("</state>", ""), xml().replace("state ", "s:state "),
    xml(body.replace("<state", '<state xmlns="foreign"')), xml(body.replace("<state", `<state xmlns="${ns}" xmlns="${ns}"`)),
    xml(body.replace("<state", '<state id="other"')), xml(body.replace(" id", "id")), xml("oops" + body),
    xml(body.replace("ship", "s<hip")), xml(body.replace("ship", "&ship")), xml(body.replace("ship", "s]]>hip")),
    xml(body.replace(edge, `<onentry><script>&broken</script></onentry>${edge}`)),
    xml(`<datamodel/><datamodel/>${body}`), xml(body, 'initial="done"'), xml(body, 'initial="unknown"'),
    xml(body, 'initial="ready done"'), xml(body, 'initial="ready" bogus="a"'), xml(body, 'datamodel="xpath"'), xml(body, 'datamodel=""'),
    xml(body.replace(edge, "")), xml(body + '<final id="unused"/>'), xml(body.replace("done\"/>", "missing\"/>")),
    xml(body + '<state id="ready"/>'), xml(body.replace(edge, edge + edge)), xml(body.replace(edge, `<state id="inner"/>${edge}`)),
    xml(body.replace(edge, `<transition target="done"/>`)), xml(body.replace(edge, `<transition event="ship"/>`)),
    xml(body.replace("ship", "*")), xml(body.replace("ship", "ship now")), xml(body.replace("ship", "ship.*")),
    xml(body.replace(edge, edge + edge.replace("ship", "ship.now"))), xml(body.replace("done\"/>", "ready done\"/>")),
    xml(body.replace('id="done"/>', `id="done">${edge}</final>`)), xml(body.replace(edge, `<invoke/>${edge}`)),
    xml(body.replace(edge, '<transition event="ship" target="done"><raise event="x"/></transition>')),
  ]) refuses(() => importScxml(source, { partial: true }));
});

it("refuses unsafe XML before scalar conversion, including inside omitted elements", () => {
  const convert = vi.spyOn(String, "fromCodePoint");
  try {
    for (const declaration of [
      '<!DOCTYPE scxml SYSTEM "file:///never-read">',
      '<!DOCTYPE scxml [<!ENTITY a "abc"><!ENTITY b "&a;&a;&a;"><!ENTITY c "&b;&b;&b;">]>',
      '<!ENTITY external SYSTEM "https://example.invalid/">',
    ]) refuses(() => importScxml(declaration + xml()), "UnsafeXml");
    for (const bad of ["&custom;", "&#0;", "&#x1;", "&#11;", "&#x1f;", "&#55296;", "&#xDFFF;", "&#xfffe;",
      "&#65535;", "&#x110000;", "&#1114112;", "&#99999999999999999999;", "&#-1;", "&#x;", "\0", "\ud800", "\uffff"]) {
      refuses(() => importScxml(xml(`<datamodel><data id="x">${bad}</data></datamodel>${body}`), { partial: true }));
      refuses(() => importScxml(xml(body.replace("ship", bad))));
    }
    expect(convert).not.toHaveBeenCalled();
  } finally {
    convert.mockRestore();
  }
});

it("caps UTF-8 bytes, XML nesting and native limits", () => {
  expect(importScxml(xml().padEnd(8 * 1024 * 1024)).blueprint).toEqual(simple);
  const depth = (n: number) =>
    xml(`<datamodel>${"<data>".repeat(n)}${"</data>".repeat(n)}</datamodel>${body}`);
  expect(importScxml(depth(30), { partial: true }).blueprint).toEqual(simple);
  for (const source of [depth(31), depth(10000), "x".repeat(8 * 1024 * 1024 + 1), "é".repeat(4 * 1024 * 1024 + 1),
    xml(`<datamodel>${"<data/>".repeat(16384)}</datamodel>${body}`),
    xml(`<datamodel ${Array.from({ length: 33 }, (_, i) => `x${i}="a"`).join(" ")}/>${body}`),
    xml(body.replace(edge, edge.repeat(1025))), xml(body + '<final id="end"/>'.repeat(255)),
  ]) refuses(() => importScxml(source, { partial: true }), "LimitExceeded");
  refuses(() => exportScxml(withEdge({ guards: [{ field: "x", op: "eq", value: { kind: "string", value: "é".repeat(2049) } }] })),
    "LimitExceeded");
  refuses(() => exportScxml(withEdge({ guards: new Array(0xffffffff) })), "LimitExceeded");
});

it("never evaluates or silently removes a condition, or accepts malformed native policies", () => {
  for (const cond of ["", "true", "a = 1", "go()", "x || true", "x &gt;= 1 || y", "x === 0; alert(1)", "x === 1.2",
    "x === 01", "x === -0", "x === 9007199254740992", "x === &quot;\\q&quot;", "x === &quot;\\ud800&quot;",
    "x &gt; false", "x === 1 &amp;&amp;", "x !== undefined &amp;&amp; x !== undefined", "_event.data.a.b === 1",
    "_event.data[evil()] === 1", "typeof _event.data.x === &quot;number&quot; &amp;&amp; _event.data.y &gt; 0",
  ]) refuses(() => importScxml(xml(body.replace("target=", `cond='${cond}' target=`)), { partial: true }));
  for (const invalid of [
    null, {}, { ...simple, id: `x"><script/>` }, { ...simple, extra: true }, { ...simple, states: new Array(3) },
    { ...simple, states: [...simple.states, { id: "stuck", kind: "intermediate" }], transitions: [
      ...simple.transitions, { id: "trap", from: "ready", to: "stuck" }, { id: "loop", from: "stuck", to: "stuck" },
    ] },
    { ...simple, states: [{ id: "ready", kind: "initial", sla: { durationMs: 1, warningMs: 1, escalationTargets: [] } }, simple.states[1]] },
    withEdge({ id: `ship" />` }), withEdge({ id: "ship..now" }), withEdge({ to: "unknown" }),
    withEdge({ required: ["field", "field"] }), withEdge({ quorum: { k: 2, actors: ["one"] } }),
    withEdge({ guards: [{ field: `x" + f()`, op: "eq", value: { kind: "integer", value: 0 } }] }),
    withEdge({ guards: [{ field: "x", op: "eq", value: { kind: "string", value: "\ud800" } }] }),
    withEdge({ guards: [{ field: "x", op: "eq", value: { kind: "string", value: "\u0000" } }] }),
    { get states() { throw new TypeError(); } },
  ]) refuses(() => exportScxml(invalid as Blueprint, { partial: true }));
  for (const options of [null, [], { partial: 1 }, { partial: "true" }, { partial: null }, { extra: true }]) {
    refuses(() => importScxml(xml(), options as never), "InvalidOptions");
    refuses(() => exportScxml(simple, options as never), "InvalidOptions");
  }
  refuses(() => importScxml(null as never), "InvalidXml");
});

it("publishes closed 2020-12 schemas for both paged, handle-based tools", () => {
  const tools = createRequire(import.meta.url)("@mayotray/workflow/scxml/tools.json");
  const ajv = new Ajv2020({ strictRequired: true });
  expect(tools).toHaveLength(2);
  for (const [i, tool] of tools.entries()) {
    const input = i ? "blueprintRef" : "textRef", output = i ? "textRef" : "blueprintRef";
    expect(tool.name).toBe(`mayotray.workflow.scxml.${i ? "exportScxml" : "importScxml"}`);
    expect(tool.mode).toBe(i ? "export" : "read");
    for (const schema of [tool.inputSchema, tool.outputSchema]) {
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(schema.additionalProperties).toBe(false);
      expect(ajv.compile(schema)({})).toBe(false);
    }
    const invoke = ajv.compile(tool.inputSchema), reply = ajv.compile(tool.outputSchema);
    expect(invoke({ [input]: "in", limit: 1, skip: 0, partial: true })).toBe(true);
    expect(invoke({ [input]: "in", limit: 257, skip: 0 })).toBe(false);
    const losses = exportScxml(purchase, { partial: true }).losses;
    expect(reply({ [output]: "out", total: losses.length, omitted: 0, losses })).toBe(true);
    expect(reply({ [output]: "out", total: 1, omitted: 0, losses: [{}] })).toBe(false);
  }
});
