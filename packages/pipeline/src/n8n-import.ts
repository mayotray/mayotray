import { check, integer, list, object, only, support } from "./n8n-guards.js";
import type { N8nLoss, ObjectData } from "./n8n-guards.js";
import { decodeNode } from "./n8n-nodes.js";
import type { Node } from "./types.js";

function flags(data: ObjectData, ...keys: string[]) {
  for (const key of keys) check(data[key] === undefined || typeof data[key] === "boolean");
}

function settings(value: unknown) {
  const s = only(value, "executionOrder", "timezone", "executionTimeout", "saveManualExecutions", "saveExecutionProgress",
    "saveDataErrorExecution", "saveDataSuccessExecution", "callerPolicy", "errorWorkflow", "maxExecutions",
    "retryOnFail", "retryCount", "retryDelay");
  flags(s, "saveManualExecutions", "saveExecutionProgress", "retryOnFail");
  check(s.timezone === undefined || typeof s.timezone === "string");
  check(s.callerPolicy === undefined || typeof s.callerPolicy === "string");
  for (const key of ["maxExecutions", "retryCount", "retryDelay"]) if (s[key] !== undefined) integer(s[key], 0);
  if (s.executionTimeout !== undefined) integer(s.executionTimeout, -1);
  for (const key of ["saveDataErrorExecution", "saveDataSuccessExecution"]) {
    support(s[key] === undefined || s[key] === "all" || s[key] === "none", "Unsupported execution history setting");
  }
  support(s.executionOrder === undefined || s.executionOrder === "v1", "Unsupported execution order");
  support(s.errorWorkflow === undefined || s.errorWorkflow === null, "Error workflows are unsupported");
  return Object.keys(s).some(key => key !== "executionOrder");
}

export function metadata(data: ObjectData, losses: N8nLoss[]) {
  only(data, "name", "versionCounter", "nodes", "connections", "id", "description", "notes", "active", "settings",
    "meta", "pinData", "versionId", "tags", "staticData", "triggerCount");
  flags(data, "active");
  if (data.id !== undefined && typeof data.id !== "string") integer(data.id, 0);
  for (const key of ["versionId", "description", "notes"]) check(data[key] === undefined || typeof data[key] === "string");
  if (data.triggerCount !== undefined) integer(data.triggerCount, 0);
  if (data.staticData !== undefined && data.staticData !== null) object(data.staticData);
  if (data.meta !== undefined) object(data.meta);
  if (data.pinData !== undefined) {
    for (const items of Object.values(object(data.pinData))) for (const item of list(items, 512)) object(item);
  }
  if (data.tags !== undefined) {
    for (const tag of list(data.tags, 512)) {
      if (typeof tag !== "string") check(typeof object(tag).name === "string");
    }
  }
  const omittedSettings = data.settings !== undefined && settings(data.settings);
  for (const key of ["id", "description", "notes", "active", "settings", "meta", "pinData", "versionId", "tags",
    "staticData", "triggerCount"]) {
    const value = data[key];
    if (value === undefined || value === null || value === false || (key === "settings" && !omittedSettings) ||
        (typeof value === "object" && Object.keys(value).length === 0)) continue;
    losses.push({ code: "OmittedMetadata", location: `/${key}`, detail: "Workflow metadata is not part of the native DAG" });
  }
}

export function importNode(raw: ObjectData, outgoing: unknown[][], arity: number, unresolved: boolean,
  location: string, losses: N8nLoss[]): Omit<Node, "id"> {
  flags(raw, "alwaysOutputData", "retryOnFail", "continueOnFail", "notesInFlow", "disabled", "executeOnce");
  check(raw.notes === undefined || typeof raw.notes === "string");
  check(raw.webhookId === undefined || typeof raw.webhookId === "string");
  check(raw.onError === undefined || typeof raw.onError === "string");
  const attempts = raw.maxTries === undefined ? 3 : integer(raw.maxTries, 2, 5);
  const wait = raw.waitBetweenTries === undefined ? 1000 : integer(raw.waitBetweenTries, 0, 5000);
  const separate = raw.onError === "continueErrorOutput";
  support(raw.onError === undefined || raw.onError === "stopWorkflow" || raw.onError === "continueRegularOutput" ||
    separate, "Unsupported error handling mode");
  check(!raw.continueOnFail || raw.onError === undefined || raw.onError === "continueRegularOutput");
  support(!unresolved, "Unresolved error routing");
  support(!raw.disabled, "Disabled nodes require bypass routing");
  const node = decodeNode(raw, outgoing.some(group => group.length), arity);
  check(arity <= 1 || node.kind === "join");
  const canRetry = node.kind === "action" || node.kind === "delay";
  support(!separate || canRetry, "Only actions and delays can route errors");
  check(outgoing.length <= (node.rules?.length ?? 0) + (separate ? 2 : 1));
  const fallback = separate && !!outgoing[1]?.length;
  if (canRetry && (raw.retryOnFail || fallback)) {
    node.retry = { maxAttempts: raw.retryOnFail ? attempts : 1, backoffMs: raw.retryOnFail ? wait : 0 };
    if (fallback) node.retry.fallbackPort = "error";
  }
  function omit(key: string, detail: string, code = "HostOwned") {
    losses.push({ code, location: `${location}/${key}`, detail });
  }
  for (const key of ["notes", "notesInFlow", "webhookId"]) {
    if (raw[key] !== undefined) omit(key, "Omitted node metadata", "OmittedMetadata");
  }
  if (raw.credentials !== undefined && Object.keys(object(raw.credentials)).length) {
    omit("credentials", "Credential references omitted; bind a host secret_ref before dispatch", "CredentialRequired");
  }
  if (raw.alwaysOutputData) omit("alwaysOutputData", "The host must supply empty output records");
  if (raw.executeOnce) omit("executeOnce", "One native run processes one record");
  if (raw.retryOnFail && !canRetry) omit("retryOnFail", "Retries are native only for actions and delays");
  if (!raw.retryOnFail) {
    for (const key of ["maxTries", "waitBetweenTries"]) {
      if (raw[key] !== undefined) omit(key, "Retries are disabled", "OmittedMetadata");
    }
  }
  if (raw.retryOnFail && canRetry && attempts > 2 && wait > 0) {
    omit("waitBetweenTries", "Native backoff scales with the failed attempt instead of remaining fixed", "RetryTiming");
  }
  if (raw.onError === "continueRegularOutput" || raw.continueOnFail) {
    omit(raw.onError ? "onError" : "continueOnFail", "Continuing on the regular output requires a host-supplied result");
  }
  if (separate) omit("onError", fallback ? "The error port receives the original input and records a dead letter"
    : "No error output is connected; failures remain dead letters");
  if (node.kind === "trigger" && object(raw.parameters).responseMode !== undefined) {
    omit("parameters/responseMode", "Webhook response timing is host-owned");
  }
  if (raw.type === "n8n-nodes-base.respondToWebhook") {
    omit("parameters", "The sink captures the record; the host must send the webhook response");
  }
  return node;
}
