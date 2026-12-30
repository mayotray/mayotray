import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type Metadata = Readonly<Record<string, string>>;
export type List = { id: string; name: string; archived: boolean; metadata?: Metadata };
export type Section = { id: string; listId: string; name: string; rank: string };
export type Status = "open" | "in_progress" | "done" | "cancelled";
export type ChecklistItem = { id: string; text: string; done: boolean };
export type ExternalRef = { kind: string; id: string };
export type Recurrence = {
  kind: "daily" | "weekly" | "monthly" | "yearly" | "interval_ms";
  interval: I64;
  mode: "from_due" | "from_completion";
  untilMs?: I64;
  remainingCount?: number;
  anchorDay?: number;
  anchorMonth?: number;
};
export type Todo = {
  id: string;
  listId: string;
  sectionId?: string;
  parentId?: string;
  title: string;
  notes?: string;
  status: Status;
  priority: number;
  rank: string;
  assignee?: string;
  labels: readonly string[];
  dueAtMs?: I64;
  scheduledAtMs?: I64;
  completedAtMs?: I64;
  checklist: readonly ChecklistItem[];
  recurrence?: Recurrence;
  recurringFromId?: string;
  externalRefs?: readonly ExternalRef[];
  metadata?: Metadata;
};
export type Draft = Pick<Todo, "id" | "listId" | "title"> &
  Partial<Omit<Todo, "status" | "completedAtMs" | "recurringFromId">>;
type Clearable = "assignee" | "notes" | "dueAtMs" | "scheduledAtMs" | "recurrence" | "externalRefs" | "metadata";
export type Update = Partial<Pick<Todo, "title" | "priority" | "labels" | Clearable>> & { clear?: readonly Clearable[] };
export type Position = { beforeId?: string; afterId?: string; sectionId?: string; parentId?: string };
export type Edit =
  | { op: "upsertList"; list: Omit<List, "archived"> & { archived?: boolean } }
  | { op: "archiveList"; listId: string; archived?: boolean }
  | { op: "upsertSection"; section: Section }
  | { op: "deleteSection"; sectionId: string; policy: "move" | "reject" }
  | { op: "createTodo"; todo: Draft }
  | { op: "updateTodo"; todoId: string; patch: Update }
  | { op: "deleteTodo"; todoId: string; policy: "cascade" | "orphan" }
  | ({ op: "reorderTodo"; todoId: string } & Position)
  | ({ op: "moveTodo"; todoId: string; listId: string } & Position)
  | { op: "setStatus"; todoId: string; status: Status }
  | { op: "addChecklistItem"; todoId: string; item: ChecklistItem }
  | { op: "toggleChecklistItem"; todoId: string; itemId: string }
  | { op: "updateChecklistItem"; todoId: string; itemId: string; text: string }
  | { op: "removeChecklistItem"; todoId: string; itemId: string }
  | { op: "reorderChecklistItem"; todoId: string; itemId: string; index: number };

export type Query = {
  listId?: string;
  sectionId?: string;
  parentId?: string;
  status?: Status;
  assignee?: string;
  label?: string;
  dueBeforeMs?: I64;
  dueAfterMs?: I64;
  overdueAsOfMs?: I64;
  externalRef?: ExternalRef;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string;
};
export type Page = { items: readonly Todo[]; nextCursor?: string };
export type TreeNode = {
  todo: Todo;
  depth: number;
  subtaskTotal: number;
  subtaskDone: number;
  checklistTotal: number;
  checklistDone: number;
};
export type Tree = { nodes: readonly TreeNode[] };
export type Summary = {
  total: number;
  byStatus: Record<Status, number>;
  byPriority: Record<0 | 1 | 2 | 3 | 4, number>;
  byList: Record<string, number>;
  byAssignee: Record<string, number>;
  overdue: number;
};
export type Snapshot = {
  engine: "mayotray.todos/1";
  schema: 1;
  tx: Tx;
  lists: readonly List[];
  sections: readonly Section[];
  todos: readonly Todo[];
};
export type Change = { element: { named: { namespace: "mayotray.todos"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
