// Preloaded with `node --import ./tests/support/host-stub.mjs` so the extension
// entry can be imported under `node --test` without Pi's host packages
// installed: `typebox` becomes a permissive `Type` proxy and the host package
// resolves to an empty module (the entry only imports host types).
import { registerHooks } from "node:module";

const TYPEBOX_STUB = `
const permissive = new Proxy(function () { return permissive; }, {
  get(_target, prop) {
    if (prop === "then") return undefined;
    return permissive;
  },
  apply() { return permissive; },
  construct() { return permissive; },
});
export const Type = permissive;
export default { Type: permissive };
`;

const HOST_STUBS = new Map([
  ["typebox", "stub:typebox"],
  ["@earendil-works/pi-coding-agent", "stub:pi-coding-agent"],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = HOST_STUBS.get(specifier);
    if (url) return { url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:typebox") return { format: "module", source: TYPEBOX_STUB, shortCircuit: true };
    if (url === "stub:pi-coding-agent") return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, context);
  },
});
