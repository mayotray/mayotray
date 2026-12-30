import { canonical } from "@mayotray/host";
import { bytes, check, convert, type Lose, type WorkflowInterchangeOptions } from "./interchange.js";
import { blueprint as validShape, id } from "./protocol.js";
import { condition, predicates } from "./scxml-conditions.js";
import { bounded, escape, namespace, parseXml, validText, type Element } from "./scxml-xml.js";
import type { Blueprint, State, Transition } from "./types.js";

export { WorkflowInterchangeError } from "./interchange.js";
export type { WorkflowInterchangeErrorCode, WorkflowInterchangeLoss, WorkflowInterchangeOptions } from "./interchange.js";

function unique(items: readonly string[]) {
  return new Set(items).size === items.length;
}

function traverse(start: string[], links: Map<string, string[]>, detail: string) {
  const seen = new Set(start);
  for (const key of seen) for (const next of links.get(key)!) seen.add(next);
  for (const key of links.keys()) check(seen.has(key), "InvalidBlueprint", `states/${key}`, detail);
}

function validate(input: Blueprint) {
  check(Array.isArray(input?.states) && Array.isArray(input.transitions), "InvalidBlueprint", "/", "Expected a blueprint");
  check(input.states.length <= 256 && input.transitions.length <= 1024, "LimitExceeded", "/", "State or edge count");
  for (const { sla } of input.states) {
    check((sla?.escalationTargets?.length ?? 0) <= 64 && (sla?.window?.weekdays?.length ?? 0) <= 7,
      "LimitExceeded", "states", "SLA target or weekday count");
  }
  for (const { required, guards, quorum } of input.transitions) {
    check((required?.length ?? 0) <= 64 && (guards?.length ?? 0) <= 64 &&
      (quorum?.actors?.length ?? 0) + (quorum?.roles?.length ?? 0) <= 64,
      "LimitExceeded", "transitions", "Field, guard or seat count");
  }
  check(validShape(input, true), "InvalidBlueprint", "/", "Invalid workflow data or identifiers");
  const { states, transitions } = input;
  const initial = states.filter(s => s.kind === "initial");
  check(initial.length === 1, "InvalidBlueprint", "states", "Expected one initial state");
  const outgoing = new Map<string, string[]>(), incoming = new Map<string, string[]>();
  const finals = new Set<string>(), events = new Set<string>();
  let size = 0;
  function count(record: State | Transition) {
    size += bytes(canonical(record)) + 1;
    check(size <= 2 * 1024 * 1024 - 512, "LimitExceeded", "/", "Workflow snapshot budget");
  }
  for (const state of states) {
    const at = `states/${state.id}`;
    check(/^[A-Za-z_]/.test(state.id), "Unsupported", at, "State IDs must be XML IDs");
    check(!outgoing.has(state.id), "InvalidBlueprint", at, "Duplicate state");
    outgoing.set(state.id, []);
    incoming.set(state.id, []);
    if (state.kind === "terminal" || state.kind === "cancelled") finals.add(state.id);
    if (state.sla) {
      const { durationMs, warningMs, escalationTargets, window } = state.sla;
      check(durationMs <= 366 * 86400000 && (warningMs === undefined || warningMs < durationMs) &&
        unique(escalationTargets) &&
        (!window || (window.weekdays.length > 0 && unique(window.weekdays))), "InvalidBlueprint", at, "Invalid SLA");
    }
    count(state);
  }
  for (const edge of transitions) {
    const at = `transitions/${edge.id}`;
    const { from, to, required = [], guards = [], quorum } = edge;
    check(!events.has(edge.id), "InvalidBlueprint", at, "Duplicate event");
    check(!edge.id.startsWith(".") && !edge.id.endsWith(".") && !edge.id.includes(".."),
      "Unsupported", at, "Empty event token");
    events.add(edge.id);
    check(outgoing.has(from) && incoming.has(to) && !finals.has(from), "InvalidBlueprint", at, "Invalid endpoints");
    outgoing.get(from)!.push(to);
    incoming.get(to)!.push(from);
    check(unique(required), "InvalidBlueprint", at, "Duplicate required field");
    for (const { value } of guards) {
      if (value.kind === "string") {
        check(value.value.length <= 4096 && bytes(value.value) <= 4096, "LimitExceeded", at, "Guard string exceeds 4096 bytes");
        check(validText(value.value), "InvalidBlueprint", at, "Invalid XML character in guard");
      }
    }
    if (quorum) {
      const { k, actors = [], roles = [] } = quorum;
      const seats = actors.length + roles.length;
      check(k <= seats && unique(actors) && unique(roles), "InvalidBlueprint", at, "Invalid quorum");
    }
    count(edge);
  }
  for (const event of events) {
    for (let dot = event.indexOf("."); dot >= 0; dot = event.indexOf(".", dot + 1)) {
      check(!events.has(event.slice(0, dot)), "Unsupported", `transitions/${event}`, "Overlapping event descriptors");
    }
  }
  traverse([initial[0]!.id], outgoing, "Unreachable state");
  traverse([...finals], incoming, "State has no exit to a final");
  return initial[0]!.id;
}

function attributes(node: Element, location: string, allowed: string[]) {
  check(!node.hasText, "InvalidDocument", location, "Unexpected text");
  for (const key of Object.keys(node.attrs)) {
    check(allowed.includes(key), "Unsupported", `${location}/@${key}`, "Unsupported attribute");
  }
}

function readChart(root: Element, lose: Lose): Blueprint {
  const { name = "workflow", version, initial, datamodel, binding } = root.attrs;
  check(root.name === "scxml" && version === "1.0", "InvalidDocument", "/", "Expected SCXML 1.0");
  attributes(root, "/scxml", ["name", "version", "initial", "datamodel", "binding"]);
  check(datamodel === undefined || datamodel === "null" || datamodel === "ecmascript", "Unsupported", "/scxml", "Data model");
  check(binding === undefined || binding === "early" || binding === "late", "InvalidDocument", "/scxml", "Binding");
  const states: State[] = [], transitions: Transition[] = [];
  let data = false;
  for (const state of root.children) {
    if (state.name === "datamodel") {
      check(!data, "InvalidDocument", "/scxml", "Duplicate datamodel");
      data = true;
      lose("DataModel", "/scxml/datamodel", "Dropped data declarations and initialization");
      continue;
    }
    const final = state.name === "final";
    check(final || state.name === "state", "Unsupported", `/scxml/${state.name}`, "Expected a flat state or final");
    const from = state.attrs.id;
    check(id(from), "InvalidDocument", "/scxml", "Expected a workflow state ID");
    const at = `/scxml/${state.name}[@id='${from}']`;
    attributes(state, at, ["id"]);
    const first = initial === undefined ? states.length === 0 : initial === from;
    states.push({ id: from, kind: final ? "terminal" : first ? "initial" : "intermediate" });
    check(states.length <= 256, "LimitExceeded", at, "State count");
    const occurrences = new Map<string, number>();
    for (const child of state.children) {
      const tag = child.name;
      const n = (occurrences.get(tag) ?? 0) + 1;
      occurrences.set(tag, n);
      const path = `${at}/${tag}[${n}]`;
      if (tag === "onentry" || tag === "onexit") {
        lose("ExecutableContent", path, `Dropped ${tag} actions`);
      } else if ((!final && tag === "datamodel") || (final && tag === "donedata")) {
        check(n === 1, "InvalidDocument", path, `Duplicate ${tag}`);
        lose("DataModel", path, `Dropped ${tag} content`);
      } else {
        check(!final && tag === "transition", "Unsupported", path, "Unsupported state content");
        attributes(child, path, ["event", "cond", "target", "type"]);
        const { event, cond, target, type } = child.attrs;
        check(!child.children.length && (type === undefined || type === "external"), "Unsupported", path,
          "Expected an external transition without actions");
        check(id(event) && id(target), "Unsupported", path, "Expected one named event and one target");
        check(cond === undefined || datamodel !== "null", "Unsupported", path, "Null data model condition");
        transitions.push({ id: event, from, to: target,
          ...(cond === undefined ? {} : predicates(cond, `${path}/@cond`, datamodel === undefined)) });
        check(transitions.length <= 1024, "LimitExceeded", path, "Transition count");
      }
    }
  }
  return { id: name, states, transitions };
}

export function importScxml(text: string, options: WorkflowInterchangeOptions = {}) {
  return convert(options, lose => {
    const blueprint = readChart(parseXml(text), lose);
    validate(blueprint);
    return { blueprint };
  });
}

export function exportScxml(blueprint: Blueprint, options: WorkflowInterchangeOptions = {}) {
  return convert(options, lose => {
    const initial = validate(blueprint);
    const edges = new Map<string, Transition[]>();
    let guarded = false;
    for (const edge of blueprint.transitions) {
      if (!edges.has(edge.from)) edges.set(edge.from, []);
      edges.get(edge.from)!.push(edge);
      if (edge.required?.length || edge.guards?.length) guarded = true;
    }
    const model = guarded ? ' datamodel="ecmascript"' : "";
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<scxml xmlns="${namespace}" version="1.0" name="${escape(blueprint.id)}" initial="${escape(initial)}"${model}>`,
    ];
    for (const state of blueprint.states) {
      const key = escape(state.id);
      if (state.kind === "terminal" || state.kind === "cancelled") {
        if (state.kind === "cancelled") lose("Cancellation", `states/${key}/kind`, "Projected cancelled as final");
        lines.push(`  <final id="${key}"/>`);
        continue;
      }
      if (state.sla) lose("Sla", `states/${key}/sla`, "Dropped deadline, warning and escalation policy");
      lines.push(`  <state id="${key}">`);
      for (const edge of edges.get(state.id)!) {
        if (edge.quorum) lose("Quorum", `transitions/${edge.id}/quorum`, "Dropped approval policy");
        const text = condition(edge);
        const cond = text ? ` cond="${escape(text)}"` : "";
        lines.push(`    <transition event="${escape(edge.id)}"${cond} target="${escape(edge.to)}"/>`);
      }
      lines.push("  </state>");
    }
    lines.push("</scxml>");
    return { text: bounded(lines.join("\n")) };
  });
}
