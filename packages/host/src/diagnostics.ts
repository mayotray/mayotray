type Diagnostic = { path: readonly string[]; expected: string; received: string; hint: string };

const requestDiagnostics = new WeakMap<Record<string, unknown>, { fields: Diagnostic; closedDetailsSchema: boolean }>();
const numericTimes = new Set([
  "mayotray.emulate", "mayotray.pipeline", "mayotray.queue", "mayotray.schedule", "mayotray.timesheets", "mayotray.workflow",
]);

export function recordInvalidRequest(details: Record<string, unknown>, request: unknown, kit: string) {
  const editKey = kit === "mayotray.commitments" || kit === "mayotray.inventory" ? "action" : "op";
  const path: string[] = [];

  function diagnostic(expected: string, received: string, hint: string, field?: string): Diagnostic {
    return { path: field === undefined ? [...path] : [...path, field], expected, received, hint };
  }

  function inspect(value: unknown, key = ""): Diagnostic | undefined {
    if (key === "rateMicroBps") {
      return diagnostic("ratePpm", key, "Use ratePpm instead of retired rateMicroBps.");
    }
    if (typeof value === "number" && (
      /^(?:clockMs|amount|qty|ratePpm|seed|interval)$/.test(key) ||
      (key.endsWith("Ms") && !numericTimes.has(kit)) ||
      (key.endsWith("Minor") && kit !== "mayotray.timesheets")
    )) {
      return diagnostic("decimal string", "number", 'Pass a decimal string, for example "5" instead of 5.');
    }
    if (Array.isArray(value)) {
      if (/^(?:availability|intervals?|windows?)$/.test(key) && value.length === 2 &&
          value.every(endpoint => typeof endpoint === "number" || typeof endpoint === "string")) {
        return diagnostic("{ startMs, endMs }", "[start, end]", "Pass an object with startMs and endMs instead of a tuple.");
      }
      const edits = path.length === 1 && key === "edits";
      for (let i = 0; i < value.length; i++) {
        const child: unknown = value[i];
        path.push(String(i));
        if (edits && child !== null && typeof child === "object" && !Array.isArray(child)) {
          if (kit === "mayotray.commitments" && Object.hasOwn(child, "op") && !Object.hasOwn(child, "action")) {
            return diagnostic("action", "op", "Use action instead of op in commitments edits.", "op");
          }
          if (!Object.hasOwn(child, "op") && !Object.hasOwn(child, "action")) {
            return diagnostic(editKey, "missing", `Specify ${editKey} for this edit.`, editKey);
          }
        }
        const found = inspect(child, Array.isArray(child) ? key : undefined);
        path.pop();
        if (found) return found;
      }
    } else if (value !== null && typeof value === "object") {
      for (const [name, child] of Object.entries(value)) {
        path.push(name.length <= 64 ? name : "…");
        const found = inspect(child, name);
        path.pop();
        if (found) return found;
      }
    }
    return undefined;
  }

  const fields = inspect(request) ?? {
    path: [],
    expected: "request matching the tool schema",
    received: "invalid request",
    hint: "Check the package tools.json schema for required fields and decimal-string types.",
  };
  requestDiagnostics.set(details, { fields, closedDetailsSchema: kit === "mayotray.calendar" });
}

export function applyRequestDiagnostic(code: string, details: Record<string, unknown>) {
  const diagnostic = code === "InvalidRequest" ? requestDiagnostics.get(details) : undefined;
  if (!diagnostic || !Object.isExtensible(details) || Object.keys(details).length !== 0) return;
  if (diagnostic.closedDetailsSchema) {
    for (const [key, value] of Object.entries(diagnostic.fields)) {
      Object.defineProperty(details, key, { value, configurable: true, writable: true });
    }
  } else {
    Object.assign(details, diagnostic.fields);
  }
  requestDiagnostics.delete(details);
}
