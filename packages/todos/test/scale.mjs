import { create, ctx, input, item, list } from "./statement.mjs";

export function richBoard(kit) {
  const lists = Array.from({ length: 20 }, (_, i) => `board-${String(i).padStart(2, "0")}`);
  const sections = lists.map(listId => ["Queue", "Ready", "Active", "Review", "Filed"].map((name, i) =>
    ({ id: `${listId}-${name}`, listId, name, rank: String(i) })));
  let { state } = kit.apply({ ...input(kit.init({ ctx }).state), edits: [
    ...lists.map(list), ...sections.flat().map(section => ({ op: "upsertSection", section })),
  ] });
  const id = n => `task-${String(n).padStart(4, "0")}`;
  for (let i = 0; i < 5000; i += 200) {
    const edits = Array.from({ length: 200 }, (_, j) => {
      const n = i + j, family = Math.floor(n / 8), member = n % 8, lane = family % 100;
      const section = sections[Math.floor(lane / 5)][lane % 5];
      return create(id(n), { listId: section.listId, sectionId: section.id, title: `Follow up on field visit ${n}`,
        ...(member ? { parentId: id(n - member + Math.floor((member - 1) / 3)) } : {}),
        priority: n % 5, assignee: `team-${n % 13}`, labels: ["field-visit", "customer-follow-up"],
        checklist: [item("verify"), item("confirm"), item("document")], dueAtMs: String(1706702400000 + n * 1000),
        notes: "Follow up after the site visit. Verify the reported details and record the owner and next milestone before closing the task.",
      });
    });
    state = kit.apply({ ...input(state), edits }).state;
  }
  return state;
}
