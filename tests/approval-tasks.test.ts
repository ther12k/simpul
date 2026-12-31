import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db";
import { migrateAuth } from "../src/auth";
import { createChannels } from "../src/channels";
import { migrateEvents } from "../src/events";
import { createAuthority } from "../src/authority";
import { createTasks } from "../src/tasks";
import { createBot, type ModelAdapter } from "../src/bot";

function setup(nowRef = { t: 1_700_000_000_000 }) {
  const db = openDb(":memory:");
  migrateAuth(db); migrateEvents(db);
  db.query("INSERT INTO users VALUES ('u1','Rizky','admin',0),('u2','Ana','member',0),('u3','Out','member',0)").run();
  const channels = createChannels(db);
  const authority = createAuthority(db, { now: () => nowRef.t });
  const tasks = createTasks(db, authority, { now: () => nowRef.t });
  const bot = createBot(db, channels, {
    authority, tasks, now: () => nowRef.t, debounceMs: 0,
    adapter: { chat: async () => ({ content: "ok" }) } as ModelAdapter,
  });
  const b = bot.ensureBot("u1")!;
  authority.ensurePrincipal("ext1", "bot_external", "u2");
  db.query("INSERT OR IGNORE INTO users VALUES ('ext1','ExtBot','member',0)").run();
  const ch = channels.createChannel({ kind: "channel", name: "general", creatorId: "u1", memberIds: [b.id, "u2", "ext1"] }) as any;
  return { db, channels, authority, tasks, bot, botId: b.id, channelId: ch.channel.id as string, nowRef };
}

describe("slice3 authority tiers", () => {
  test("deny-default: unknown action, external structural, non-member, owner-not-member", () => {
    const { authority, channels, botId, channelId } = setup();
    expect(authority.authorize({ actorId: "u1", action: "nope.do", channelId }).allow).toBe(false);
    expect(authority.authorize({ actorId: "ext1", action: "channel.delete", channelId }).allow).toBe(false);
    expect(authority.authorize({ actorId: "ext1", action: "channel.create" }).allow).toBe(false);
    expect(authority.authorize({ actorId: "ext1", action: "message.post", channelId }).allow).toBe(true);
    expect(authority.authorize({ actorId: "ext1", action: "task.create", channelId }).allow).toBe(false);
    expect(authority.authorize({ actorId: "u3", action: "message.list", channelId }).allow).toBe(false);
    // Bot in a channel its owner is not in: owner ∩ bot denies.
    const other = channels.createChannel({ kind: "channel", name: "botonly", creatorId: "u2", memberIds: [botId] }) as any;
    const d = authority.authorize({ actorId: botId, action: "message.post", channelId: other.channel.id });
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.reason).toContain("owner");
    // Tier mapping
    expect(authority.authorize({ actorId: "u1", action: "task.list", channelId }))
      .toMatchObject({ allow: true, tier: 1, needsApproval: false });
    expect(authority.authorize({ actorId: botId, action: "task.create", channelId }))
      .toMatchObject({ allow: true, tier: 2, needsApproval: false });
    expect(authority.authorize({ actorId: botId, action: "channel.delete", channelId, requireRole: ["owner", "admin"] }).allow).toBe(false); // bot is member role
  });

  test("approval consume-once exact args + replay 409 + wrong approver 403", () => {
    const { db, authority, channelId, botId } = setup();
    db.query("UPDATE channel_members SET role='admin' WHERE channel_id=? AND user_id=?").run(channelId, botId);
    const a = authority.requestApproval({ action: "channel.delete",
      args: { channelId }, requestedBy: botId, approverId: "u1", channelId });
    expect(a.expiresAt - a.createdAt).toBe(15 * 60_000);
    let executed: unknown = null;
    const wrong = authority.approve(a.id, "u2", () => { executed = "wrong"; });
    expect(wrong).toMatchObject({ status: 403 });
    expect(executed).toBeNull();
    const ok = authority.approve(a.id, "u1", (action, args) => { executed = { action, args }; return { deleted: args.channelId }; });
    expect("approval" in ok && ok.approval?.status).toBe("consumed");
    expect(executed).toEqual({ action: "channel.delete", args: { channelId } });
    const replay = authority.approve(a.id, "u1", () => { executed = "replay"; });
    expect(replay).toMatchObject({ status: 409 });
    expect(executed).not.toBe("replay");
    expect(authority.reject(a.id, "u1")).toMatchObject({ status: 409 });
  });

  test("approval expiry 410 + reject path", () => {
    const s = setup();
    const a = s.authority.requestApproval({ action: "channel.delete",
      args: { channelId: s.channelId }, requestedBy: s.botId, approverId: "u1", channelId: s.channelId });
    s.nowRef.t += 15 * 60_000 + 1;
    expect(s.authority.approve(a.id, "u1", () => ({}))).toMatchObject({ status: 410 });
    expect(s.authority.listApprovals("u1").length).toBe(0); // expired, not pending
    const b = s.authority.requestApproval({ action: "task.delete",
      args: { taskId: "x" }, requestedBy: s.botId, approverId: "u1" });
    const rejected = s.authority.reject(b.id, "u1");
    expect("approval" in rejected && rejected.approval?.status).toBe("rejected");
    expect(s.authority.approve(b.id, "u1", () => ({}))).toMatchObject({ status: 409 });
  });

  test.each(["bot scope", "all bot scopes", "owner scope", "owner membership", "owner role", "bot role", "kill"])(
    "approval is denied and audited when current %s no longer permits it", (change) => {
      const { db, authority, bot, channelId, botId } = setup();
      db.query("UPDATE channel_members SET role='admin' WHERE channel_id=? AND user_id=?").run(channelId, botId);
      const approval = authority.requestApproval({ action: "channel.delete", args: { channelId },
        requestedBy: botId, approverId: "u1", channelId });
      if (change.endsWith("scope")) db.query("DELETE FROM principal_scopes WHERE principal_id=? AND scope='structure.write'")
        .run(change === "bot scope" ? botId : "u1");
      if (change === "all bot scopes") db.query("DELETE FROM principal_scopes WHERE principal_id=?").run(botId);
      if (change === "owner membership") db.query("DELETE FROM channel_members WHERE channel_id=? AND user_id='u1'").run(channelId);
      if (change.endsWith("role")) db.query("UPDATE channel_members SET role='member' WHERE channel_id=? AND user_id=?")
        .run(channelId, change === "bot role" ? botId : "u1");
      if (change === "kill") bot.setKill("global", true, "u1");
      let ran = false;
      expect(authority.approve(approval.id, "u1", () => { ran = true; })).toMatchObject({ status: 403 });
      expect(ran).toBe(false);
      expect(authority.getApproval(approval.id)?.status).toBe("failed");
      expect(db.query("SELECT 1 FROM audit_logs WHERE action='approval.denied' AND target=?").get(approval.id)).not.toBeNull();
      db.close();
    });

  test("approval cannot redirect a task delete or let arguments supply an executor identity", () => {
    const { db, tasks, authority, botId, channelId } = setup();
    const task = tasks.createTask({ actorId: "u1", channelId, title: "Original" });
    if ("error" in task) throw new Error(task.error);
    const approval = authority.requestApproval({ action: "task.delete", args: { taskId: task.task.id, actorId: "u3" },
      requestedBy: botId, approverId: "u1", channelId });
    const args = authority.approve(approval.id, "u1", (_action, _args, actorId) => actorId);
    expect(args).toMatchObject({ result: botId });
    const redirected = authority.requestApproval({ action: "task.delete", args: { taskId: task.task.id },
      requestedBy: botId, approverId: "u1", channelId });
    db.exec("UPDATE tasks SET channel_id=NULL");
    expect(authority.approve(redirected.id, "u1", () => { throw new Error("must not execute"); })).toMatchObject({ status: 403 });
    db.close();
  });

  test("bot channel.delete tool -> approval card, owner approve deletes channel", async () => {
    const s = setup();
    // Make bot admin so role gate passes, owner u1 approves.
    s.db.query("UPDATE channel_members SET role='admin' WHERE channel_id=? AND user_id=?").run(s.channelId, s.botId);
    const bot2 = createBot(s.db, s.channels, { authority: s.authority, tasks: s.tasks,
      now: () => s.nowRef.t, debounceMs: 0,
      adapter: { chat: async (input: any) => input.user.includes("Tool results")
        ? { content: "Approval requested." }
        : { toolCalls: [{ id: "1", name: "channel.delete", args: { channelId: s.channelId } }] } } });
    const msg = s.channels.postMessage({ channelId: s.channelId, authorId: "u1", body: "@RizkyBot delete this" }) as any;
    const [job] = bot2.enqueueForMessage(msg.message);
    expect((await bot2.runJob(job!.jobId)).status).toBe("done");
    expect(s.channels.channelExists(s.channelId)).not.toBeNull(); // not yet deleted
    const pending = s.authority.listApprovals("u1");
    expect(pending.length).toBe(1);
    expect(pending[0]!.action).toBe("channel.delete");
    const r = s.authority.approve(pending[0]!.id, "u1", (action, args) => {
      expect(action).toBe("channel.delete");
      return s.channels.deleteChannel(String(args.channelId));
    });
    expect(r).toMatchObject({ approval: { status: "consumed" } });
    expect(s.channels.channelExists(s.channelId)).toBeNull();
  });
});

describe("slice3 tasks", () => {
  test("CRUD assign human+bot, checklist, due, status, access deny", () => {
    const { tasks, channelId, botId } = setup();
    const created = tasks.createTask({ actorId: "u1", channelId, title: "Ship slice3",
      assigneeId: botId, dueAt: 1_700_100_000_000, checklist: ["authority", "tasks"] }) as any;
    expect(created.task.assigneeId).toBe(botId);
    expect(created.task.checklist.length).toBe(2);
    const id = created.task.id;
    // Outsider denied everywhere.
    expect(tasks.getTask("u3", id)).toMatchObject({ status: 403 });
    expect(tasks.updateTask("u3", id, { status: "done" })).toMatchObject({ status: 403 });
    expect(tasks.listTasks("u3", { channelId })).toMatchObject({ status: 403 });
    // Reassign to human, toggle checklist, complete.
    const item = created.task.checklist[0];
    const toggled = tasks.toggleChecklist("u2", id, item.id, true) as any;
    expect(toggled.task.checklist[0].done).toBe(true);
    const added = tasks.addChecklist("u1", id, "review") as any;
    expect(added.task.checklist.length).toBe(3);
    const done = tasks.updateTask("u1", id, { assigneeId: "u2", status: "done" }) as any;
    expect(done.task.status).toBe("done");
    expect(done.task.completedAt).not.toBeNull();
    expect(done.task.assigneeId).toBe("u2");
    const listed = tasks.listTasks("u2", { channelId, status: "done" }) as any;
    expect(listed.tasks.map((t: any) => t.id)).toContain(id);
    // Validation: non-member assignee, unknown assignee.
    expect(tasks.createTask({ actorId: "u1", channelId, title: "x", assigneeId: "u3" }))
      .toMatchObject({ status: 422 });
    expect(tasks.createTask({ actorId: "u1", channelId, title: "x", assigneeId: "ghost" }))
      .toMatchObject({ status: 404 });
    // Delete (Tier3 executor path).
    expect(tasks.deleteTask("u1", id)).toMatchObject({ ok: true });
    expect(tasks.getTask("u1", id)).toMatchObject({ status: 404 });
  });

  test("external companion cannot create task (scope deny)", () => {
    const { tasks, channelId } = setup();
    expect(tasks.createTask({ actorId: "ext1", channelId, title: "nope" }))
      .toMatchObject({ status: 403 });
  });

  test("task cursors preserve order through tied due dates, undated tasks, and access filters", () => {
    const { db, tasks, channels, channelId } = setup();
    try {
      const add = (title: string, dueAt: number | null, channel: string | null = channelId, actorId = "u1") => {
        const result = tasks.createTask({ actorId, channelId: channel, title, dueAt, assigneeId: actorId });
        if ("error" in result) throw new Error(result.error);
        return result.task.id;
      };
      const tied = [add("Tied 1", 10), add("Tied 2", 10), add("Tied 3", 10)].sort();
      const early = add("Early", 1);
      const undated = add("Undated", null);
      const personal = add("Personal", 2, null);
      const secret = channels.createChannel({ kind: "channel", name: "Hidden", creatorId: "u3" });
      if ("error" in secret) throw new Error(secret.error);
      add("Hidden task", 3, secret.channel.id, "u3");
      const collect = (channelId?: string) => {
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = tasks.listTasks("u1", { channelId, limit: 2, cursor });
          if ("error" in page) throw new Error(page.error);
          expect(page.total).toBe(channelId ? 5 : 6);
          expect(page.myOpen).toBe(page.total);
          ids.push(...page.tasks.map((task) => task.id));
          cursor = page.nextCursor ?? undefined;
          if (ids.length > 6) throw new Error("Task cursor did not advance");
        } while (cursor);
        return ids;
      };
      expect(collect()).toEqual([early, personal, ...tied, undated]);
      expect(collect(channelId)).toEqual([early, ...tied, undated]);
      expect(tasks.listTasks("u1", { cursor: "invalid" })).toMatchObject({ status: 422 });
      const page = tasks.listTasks("u1", { channelId, limit: 1 });
      if ("error" in page) throw new Error(page.error);
      expect(tasks.listTasks("u3", { channelId, cursor: page.nextCursor! })).toMatchObject({ status: 403 });
    } finally {
      db.close();
    }
  });
});
