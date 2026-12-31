import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Authority } from "./authority";
import type { EventHub } from "./events";

/** Slice 3: full tasks — assign human/bot, checklist, due, status.
 * Access deny-default: channel member, or creator/assignee for
 * channel-less tasks. Writes go through authority tiers + audit. */

export type TaskStatus = "open" | "doing" | "done" | "cancelled";
export type Task = {
  id: string; channelId: string | null; title: string; description: string | null;
  assigneeId: string | null; createdBy: string; status: TaskStatus;
  dueAt: number | null; createdAt: number; updatedAt: number; completedAt: number | null;
  checklist: { id: string; title: string; done: boolean; position: number }[];
};
const taskCursor = z.tuple([z.literal([0, 1]), z.int(), z.int(), z.string().min(1)]);

function readTaskCursor(cursor: string) {
  try {
    return taskCursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

export function migrateTasks(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, channel_id TEXT, title TEXT NOT NULL,
    assignee_id TEXT, created_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL)`);
  const cols = (db.query("PRAGMA table_info(tasks)").all() as any[]).map((c) => c.name);
  const add = (name: string, ddl: string) => {
    if (!cols.includes(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`);
  };
  add("description", "description TEXT");
  add("due_at", "due_at INTEGER");
  add("updated_at", "updated_at INTEGER");
  add("completed_at", "completed_at INTEGER");
  db.exec(`CREATE TABLE IF NOT EXISTS task_checklist (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_channel ON tasks(channel_id, status, due_at);
    CREATE INDEX IF NOT EXISTS tasks_assignee ON tasks(assignee_id, status, due_at);`);
}

export function createTasks(db: Database, authority: Authority, opts: { now?: () => number; hub?: EventHub } = {}) {
  migrateTasks(db);
  const now = opts.now ?? Date.now;
  const err = (error: string, status: number) => ({ error, status });
  const userExists = (id: string) => id !== "system:deleted" && db.query("SELECT id FROM users WHERE id=?").get(id) !== null;
  const isMember = (channelId: string, userId: string) =>
    db.query("SELECT 1 FROM channel_members WHERE channel_id=? AND user_id=?").get(channelId, userId) !== null;

  const row = (r: any): Task => ({
    id: r.id, channelId: r.channel_id, title: r.title, description: r.description,
    assigneeId: r.assignee_id, createdBy: r.created_by, status: r.status,
    dueAt: r.due_at, createdAt: r.created_at, updatedAt: r.updated_at ?? r.created_at,
    completedAt: r.completed_at,
    checklist: (db.query("SELECT * FROM task_checklist WHERE task_id=? ORDER BY position, created_at")
      .all(r.id) as any[]).map((c) => ({ id: c.id, title: c.title, done: !!c.done, position: c.position })),
  });
  const raw = (id: string) => db.query("SELECT * FROM tasks WHERE id=?").get(id) as any;
  const canAccess = (r: any, actorId: string) =>
    r.channel_id !== null ? isMember(r.channel_id, actorId) :
      r.created_by === actorId || r.assignee_id === actorId;
  const invalidate = (actorId: string, channelId: string | null, ...targets: (string | null)[]) => {
    if (channelId) opts.hub?.invalidate({ type: "task.changed", actorId, channelId });
    else for (const targetUserId of new Set(targets))
      if (targetUserId) opts.hub?.invalidate({ type: "task.changed", actorId, targetUserId });
  };

  function createTask(input: {
    actorId: string; channelId?: string | null; title: string; description?: string;
    assigneeId?: string | null; dueAt?: number | null; checklist?: string[]; mcp?: boolean;
  }) {
    if (!input.title?.trim()) return err("title required", 422);
    const channelId = input.channelId ?? null;
    if (input.mcp && !channelId) return err("MCP tasks need a conversation", 422);
    const decision = (input.mcp ? authority.authorizeMcp : authority.authorize)({ actorId: input.actorId, action: "task.create", channelId });
    if (!decision.allow) return err(decision.reason, 403);
    if (channelId && !db.query("SELECT id FROM channels WHERE id=?").get(channelId))
      return err("Channel not found", 404);
    const assigneeId = input.assigneeId ?? null;
    if (assigneeId) {
      if (!userExists(assigneeId)) return err(`Unknown assignee ${assigneeId}`, 404);
      if (channelId && !isMember(channelId, assigneeId))
        return err("Assignee is not a channel member", 422);
    }
    const id = crypto.randomUUID();
    return db.transaction(() => {
      db.query(`INSERT INTO tasks (id,channel_id,title,description,assignee_id,created_by,status,due_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'open',?,?,?)`)
        .run(id, channelId, input.title.trim(), input.description ?? null, assigneeId,
          input.actorId, input.dueAt ?? null, now(), now());
      (input.checklist ?? []).forEach((title, i) => {
        if (title.trim()) db.query("INSERT INTO task_checklist VALUES (?,?,?,?,?,?)")
          .run(crypto.randomUUID(), id, title.trim(), 0, i, now());
      });
      authority.audit(input.actorId, authority.principal(input.actorId)?.owner_id ?? null,
        "task.create", id, { title: input.title, assigneeId, channelId });
      invalidate(input.actorId, channelId, input.actorId, assigneeId);
      return { task: row(raw(id)) };
    })();
  }

  function listTasks(actorId: string, filter: {
    channelId?: string; assigneeId?: string; status?: string; limit?: number; cursor?: string;
  } = {}, mcp = false) {
    if (mcp && !filter.channelId) return err("MCP tasks need a conversation", 422);
    const decision = (mcp ? authority.authorizeMcp : authority.authorize)({ actorId, action: "task.list", channelId: filter.channelId ?? null });
    if (!decision.allow) return err(decision.reason, 403);
    const cursor = filter.cursor === undefined ? null : readTaskCursor(filter.cursor);
    if (filter.cursor !== undefined && !cursor) return err("Invalid task cursor", 422);
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 200);
    const ownerId = authority.principal(actorId)?.owner_id ?? null;
    const where = `
      ((channel_id IS NULL AND (created_by=? OR assignee_id=?)) OR (channel_id IS NOT NULL AND EXISTS
        (SELECT 1 FROM channel_members m WHERE m.channel_id=tasks.channel_id AND m.user_id=?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id=tasks.channel_id AND m.user_id=?))))
      ${filter.channelId ? "AND channel_id=?" : ""} ${filter.assigneeId ? "AND assignee_id=?" : ""}
      ${filter.status ? "AND status=?" : ""}`;
    const args = [actorId, actorId, actorId, ownerId, ownerId,
      ...(filter.channelId ? [filter.channelId] : []),
      ...(filter.assigneeId ? [filter.assigneeId] : []),
      ...(filter.status ? [filter.status] : [])];
    const order = "(due_at IS NULL), COALESCE(due_at,0), created_at, id";
    const rows = db.query(`SELECT * FROM tasks WHERE ${where}
      ${cursor ? `AND (${order}) > (?, ?, ?, ?)` : ""}
      ORDER BY ${order} LIMIT ?`).all(...args, ...(cursor ?? []), limit + 1) as any[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit
      ? Buffer.from(JSON.stringify([Number(last.due_at === null), last.due_at ?? 0, last.created_at, last.id])).toString("base64url")
      : null;
    const counts = db.query(`SELECT COUNT(*) AS total,
      COUNT(CASE WHEN assignee_id=? AND status IN ('open','doing') THEN 1 END) AS myOpen
      FROM tasks WHERE ${where}`).get(actorId, ...args) as { total: number; myOpen: number };
    return { tasks: page.map(row), nextCursor, ...counts };
  }

  function getTask(actorId: string, id: string, mcp = false) {
    const r = raw(id);
    if (!r) return err("Task not found", 404);
    if (!canAccess(r, actorId)) return err("Not allowed", 403);
    if (mcp && !r.channel_id) return err("Task not found", 404);
    const decision = (mcp ? authority.authorizeMcp : authority.authorize)({ actorId, action: "task.read", channelId: r.channel_id });
    if (!decision.allow) return err(decision.reason, 403);
    return { task: row(r) };
  }

  const updateTask = db.transaction((actorId: string, id: string, patch: {
    title?: string; description?: string | null; assigneeId?: string | null;
    dueAt?: number | null; status?: TaskStatus;
  }, mcp = false) => {
    const r = raw(id);
    if (!r) return err("Task not found", 404);
    if (!canAccess(r, actorId)) return err("Not allowed", 403);
    const action = patch.status === "done" ? "task.complete" : "task.update";
    if (mcp && !r.channel_id) return err("Task not found", 404);
    const decision = (mcp ? authority.authorizeMcp : authority.authorize)({ actorId, action, channelId: r.channel_id });
    if (!decision.allow) return err(decision.reason, 403);
    if (patch.assigneeId) {
      if (!userExists(patch.assigneeId)) return err(`Unknown assignee ${patch.assigneeId}`, 404);
      if (r.channel_id && !isMember(r.channel_id, patch.assigneeId))
        return err("Assignee is not a channel member", 422);
    }
    if (patch.title !== undefined && !patch.title.trim()) return err("title required", 422);
    const status = patch.status ?? r.status;
    db.query(`UPDATE tasks SET title=?, description=?, assignee_id=?, due_at=?, status=?,
      completed_at=?, updated_at=? WHERE id=?`)
      .run(patch.title?.trim() ?? r.title,
        patch.description !== undefined ? patch.description : r.description,
        patch.assigneeId !== undefined ? patch.assigneeId : r.assignee_id,
        patch.dueAt !== undefined ? patch.dueAt : r.due_at,
        status,
        status === "done" ? (r.completed_at ?? now()) : null,
        now(), id);
    authority.audit(actorId, authority.principal(actorId)?.owner_id ?? null,
      action, id, { patch });
    invalidate(actorId, r.channel_id, r.created_by, r.assignee_id, patch.assigneeId ?? null);
    return { task: row(raw(id)) };
  }).immediate;

  const addChecklist = db.transaction((actorId: string, taskId: string, title: string, mcp = false) => {
    const r = raw(taskId);
    if (!r) return err("Task not found", 404);
    if (!canAccess(r, actorId)) return err("Not allowed", 403);
    if (mcp && !r.channel_id) return err("Task not found", 404);
    const decision = (mcp ? authority.authorizeMcp : authority.authorize)({ actorId, action: "task.checklist", channelId: r.channel_id });
    if (!decision.allow) return err(decision.reason, 403);
    if (!title?.trim()) return err("title required", 422);
    const pos = (db.query("SELECT COALESCE(MAX(position),-1)+1 p FROM task_checklist WHERE task_id=?")
      .get(taskId) as any).p;
    const id = crypto.randomUUID();
    db.query("INSERT INTO task_checklist VALUES (?,?,?,?,?,?)").run(id, taskId, title.trim(), 0, pos, now());
    authority.audit(actorId, null, "task.checklist_add", taskId, { title });
    invalidate(actorId, r.channel_id, r.created_by, r.assignee_id);
    return { task: row(raw(taskId)) };
  }).immediate;

  const toggleChecklist = db.transaction((actorId: string, taskId: string, itemId: string, done: boolean, mcp = false) => {
    const r = raw(taskId);
    if (!r) return err("Task not found", 404);
    if (!canAccess(r, actorId)) return err("Not allowed", 403);
    if (mcp && !r.channel_id) return err("Task not found", 404);
    const decision = (mcp ? authority.authorizeMcp : authority.authorize)({ actorId, action: "task.checklist", channelId: r.channel_id });
    if (!decision.allow) return err(decision.reason, 403);
    const updated = db.query("UPDATE task_checklist SET done=? WHERE id=? AND task_id=? RETURNING id")
      .get(done ? 1 : 0, itemId, taskId);
    if (!updated) return err("Checklist item not found", 404);
    authority.audit(actorId, null, "task.checklist_toggle", taskId, { itemId, done });
    invalidate(actorId, r.channel_id, r.created_by, r.assignee_id);
    return { task: row(raw(taskId)) };
  }).immediate;

  /** Tier3: caller (human direct, or approved bot request) already gated. */
  const deleteTask = db.transaction((actorId: string, id: string) => {
    const r = raw(id);
    if (!r) return err("Task not found", 404);
    if (!canAccess(r, actorId)) return err("Not allowed", 403);
    db.query("DELETE FROM task_checklist WHERE task_id=?").run(id);
    db.query("DELETE FROM tasks WHERE id=?").run(id);
    authority.audit(actorId, authority.principal(actorId)?.owner_id ?? null, "task.delete", id);
    invalidate(actorId, r.channel_id, r.created_by, r.assignee_id);
    return { ok: true };
  }).immediate;

  return { createTask, listTasks, getTask, updateTask, addChecklist, toggleChecklist, deleteTask };
}
export type Tasks = ReturnType<typeof createTasks>;
