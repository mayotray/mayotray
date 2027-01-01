import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

const platform = new Set([DurableObject.prototype, WorkerEntrypoint.prototype, RpcTarget.prototype]);

export function assertRpcSurface(entrypoint, expected) {
  const methods = new Set();
  for (let proto = entrypoint.prototype; !platform.has(proto); proto = Object.getPrototypeOf(proto)) {
    if (proto === Object.prototype || !proto) throw new Error(`${entrypoint.name} is not an RPC class`);
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
      if (name === "constructor") continue;
      if (typeof descriptor.value !== "function") throw new Error(`Unexpected RPC property: ${entrypoint.name}.${name}`);
      methods.add(name);
    }
  }
  const actual = [...methods].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected.toSorted())) {
    throw new Error(`${entrypoint.name} RPC surface: expected [${expected}], received [${actual}]`);
  }
}

export const storageMethods = [
  "identity", "inject", "head", "historyIdentity", "floor", "receipt", "load", "range", "compact", "commit", "damage", "restore",
];
