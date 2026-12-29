export function routingWorkflow(arms: number, labels: "name" | "id" | "mixed") {
  const nodes: { id: string; name: string; type: string; typeVersion: number; position: number[]; parameters: object }[] = [];
  const connections: Record<string, { main: { node: string; index: number; type: string }[][] }> = {};
  function add(name: string, type: string, typeVersion: number, parameters: object, flags = {}) {
    const index = nodes.length;
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    nodes.push({ id, name, type: `n8n-nodes-base.${type}`, typeVersion, position: [200 * index, 0], parameters, ...flags });
  }
  function link(from: number, output: number, to: number, index = 0) {
    const source = nodes[from]!;
    const target = nodes[to]!;
    const sourceKey = labels === "mixed" ? (from % 2 ? source.id : source.name) : source[labels];
    const node = labels === "mixed" ? `${target.name.toLowerCase().replaceAll(" ", "-")}-${target.id}` : target[labels];
    const group = connections[sourceKey] ??= { main: [] };
    group.main[output] = [{ node, type: "main", index }];
  }
  function assign(name: string, field: string, value: string) {
    add(name, "set", 3.4, {
      includeOtherFields: true, assignments: { assignments: [{ name: field, type: "string", value }] },
    });
  }
  add("Intake", "webhook", 2.1, { path: "orders", httpMethod: "POST", responseMode: "responseNode" },
    { webhookId: "private-route" });
  const values = Array.from({ length: arms - 1 }, (_, i) => ({
    renameOutput: true, outputKey: `region${i}`,
    conditions: { conditions: [{ leftValue: "={{ $json.region }}", rightValue: String(i),
      operator: { type: "string", operation: "equals" } }] },
  }));
  add("Route", "switch", 3.2, { rules: { values }, options: { fallbackOutput: "extra" } });
  for (let i = 0; i < arms; i++) {
    assign(`Prepare ${i}`, "route", String(i));
    add(`Dispatch ${i}`, "httpRequest", 4.2, {
      url: `https://example.invalid/orders/${i}`, method: "POST", options: {},
      authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    }, {
      onError: "continueErrorOutput", retryOnFail: true, maxTries: 2, waitBetweenTries: 500, alwaysOutputData: true,
      credentials: { httpHeaderAuth: { id: `private-id-${i}`, name: "private-account" } },
      disabled: false, notes: "private-instructions", notesInFlow: true,
    });
    assign(`Receipt ${i}`, "status", "accepted");
    assign(`Queue ${i}`, "status", "pending");
  }
  const merge = nodes.length;
  add("Results", "merge", 3.2, { mode: "append", numberInputs: arms * 2 });
  add("Response", "respondToWebhook", 1.4, { respondWith: "firstIncomingItem", options: { responseCode: 200 } });
  link(0, 0, 1);
  for (let i = 0; i < arms; i++) {
    const offset = 2 + 4 * i;
    link(1, i, offset);
    link(offset, 0, offset + 1);
    link(offset + 1, 0, offset + 2);
    link(offset + 1, 1, offset + 3);
    link(offset + 2, 0, merge, 2 * i);
    link(offset + 3, 0, merge, 2 * i + 1);
  }
  link(merge, 0, merge + 1);
  return {
    name: "Order routing", id: "private-workflow", versionCounter: 7, active: true, versionId: "private-version",
    description: "private-description", notes: "private-notes", triggerCount: 1, tags: [{ name: "private-tag" }],
    settings: { executionOrder: "v1", timezone: "UTC", saveExecutionProgress: false, executionTimeout: 300 },
    staticData: { cursor: "private-cursor" }, meta: { instanceId: "private-instance" },
    pinData: { Intake: [{ json: { token: "private-pin" } }] }, nodes, connections,
  };
}
