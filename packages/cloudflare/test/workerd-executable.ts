import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const workerd: string = require("workerd").default;
