import { copyFileSync } from "node:fs";

copyFileSync(new URL("../../../.agents/skills/mayotray/SKILL.md", import.meta.url),
  new URL("../dist/SKILL.md", import.meta.url));
