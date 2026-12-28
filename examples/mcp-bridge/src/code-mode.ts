export type Descriptor = {
  name: string;
  description: string;
  inputSchema: object;
  outputSchema: object;
  mode: string;
};

export function codeMode(catalog: readonly Descriptor[], passthrough: ReadonlyMap<string, () => Promise<unknown>>) {
  return {
    search(query: string) {
      if (typeof query !== "string" || query.length > 128) throw new Error("InvalidSearch");
      const words = query.toLowerCase().trim().split(/\s+/);
      if (!words[0]) throw new Error("InvalidSearch");
      return catalog.filter(({ name, description }) => {
        const text = `${name} ${description}`.toLowerCase();
        return words.every(word => text.includes(word));
      }).slice(0, 16);
    },
    async execute(program: string) {
      if (typeof program !== "string" || program.length > 1024) throw new Error("ProgramLimit");
      const names: unknown = JSON.parse(program);
      if (!Array.isArray(names) || names.length === 0 || names.length > 4) throw new Error("ProgramLimit");
      const calls = names.map(name => {
        const call = typeof name === "string" ? passthrough.get(name) : undefined;
        if (!call) throw new Error("CapabilityDenied");
        return call;
      });
      const results = [];
      for (const call of calls) results.push(await call());
      return results;
    },
  };
}
