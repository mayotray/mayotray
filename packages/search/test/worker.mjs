import { replay } from "./browser.mjs";
import expected from "./expected.txt";
import search from "./search.wasm";
import brain from "./brain.wasm";

export default {
  async test() {
    if (await replay(search, brain) !== expected) throw new Error("Packed workerd replay differs from Node");
  },
};
