import type { Database } from "bun:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Attach } from "./attach";
import { argsHash, tierOf, type Authority } from "./authority";
import type { Channels } from "./channels";
import { MAX_DOC_BYTES, type Docs } from "./docs";
import { channelMove, groupCreate, groupUpdate, sectionUpdate, sidebarId as id, sidebarName as name, type Sidebar } from "./sidebar";
import { spaceCatalog, spaceContent, spaceVersion, type SpaceContent } from "./space-templates";
import { renderSpace, type Spaces } from "./spaces";
import type { Tasks } from "./tasks";

type Services = { db: Database; channels: Channels; authority: Authority; attach: Attach;
  tasks: Tasks; docs: Docs; sidebar: Sidebar; spaces: Spaces; origin: string };
const limit = z.int().min(1).max(200).optional();
const channel = { channelId: id };
const taskId = { ...channel, taskId: id };
const docId = { ...channel, docId: id };
const spaceId = { ...channel, spaceId: id };
const version = { ...spaceId, version: spaceVersion.optional() };
const messageId = { ...channel, messageId: z.int().positive() };
const member = { ...channel, userId: id };
const topic = z.string().max(280).nullable().optional();
const status = z.enum(["open", "doing", "done", "cancelled"]).optional();
const title = z.string().trim().min(1).max(280);
const taskFields = { description: z.string().max(4000).nullable().optional(), assigneeId: id.nullable().optional(),
  dueAt: z.int().positive().nullable().optional() };
const text = z.string().trim().min(1).max(8000);
const posting = { ...channel, body: text, idempotencyKey: z.string().min(1).max(200).optional(),
  mentionUserIds: z.array(id).max(50).optional() };
const missing = (error: string) => ({ error, status: 404 });
const result = (value: object): CallToolResult => {
  const isError = "error" in value;
  // Keep large binary reads in structuredContent only.
  const summary = "encoding" in value ? { doc: "doc" in value ? value.doc : null, encoding: value.encoding } : value;
  return { isError, structuredContent: { ...value }, content: [{ type: "text", text: JSON.stringify(summary) }] };
};

export function createMcp({ db, channels, authority, attach, tasks, docs, sidebar, spaces, origin }: Services) {
  const taskIn = (cid: string, tid: string) => !!db.query("SELECT 1 FROM tasks WHERE channel_id=? AND id=?").get(cid, tid);
  const human = (uid: string) => !!db.query(`SELECT 1 FROM users u LEFT JOIN principals p ON p.id=u.id
    WHERE u.id=? AND u.id!='system:deleted' AND COALESCE(p.type,'human')='human'`).get(uid);

  const destructive = {
    "channel.delete": { schema: z.strictObject(channel), run: (a: { channelId: string }) => channels.deleteChannel(a.channelId) },
    "group.delete": { schema: z.strictObject({ groupId: id }), run: (a: { groupId: string }, actor: string) =>
      sidebar.deleteGroup(actor, a.groupId) },
    "channel.member_remove": { schema: z.strictObject(member), run: (a: { channelId: string; userId: string }, actor: string) =>
      channels.changeMember(a.channelId, actor, a.userId) },
    "channel.member_role": { schema: z.strictObject({ ...member, role: z.enum(["admin", "member"]) }),
      run: (a: { channelId: string; userId: string; role: "admin" | "member" }, actor: string) =>
        channels.changeMember(a.channelId, actor, a.userId, a.role) },
    "message.delete": { schema: z.strictObject(messageId), run: (a: { channelId: string; messageId: number }, actor: string) =>
      channels.changeMessage(a.channelId, actor, a.messageId) },
    "task.delete": { schema: z.strictObject(taskId), run: (a: { channelId: string; taskId: string }, actor: string) =>
      taskIn(a.channelId, a.taskId) ? tasks.deleteTask(actor, a.taskId) : missing("Task not found") },
    "doc.delete": { schema: z.strictObject(docId), run: (a: { channelId: string; docId: string }, actor: string) =>
      docs.deleteDoc(a.channelId, a.docId, actor) },
  };
  const executeApproved = (action: string, args: Record<string, unknown>, actor: string) => {
    // Parse again at the executor boundary. The approval handler supplies only stored arguments.
    const run = <T>(op: { schema: z.ZodType<T>; run: (a: T, actor: string) => object }) => op.run(op.schema.parse(args), actor);
    switch (action) {
      case "channel.delete": return run(destructive[action]);
      case "group.delete": return run(destructive[action]);
      case "channel.member_remove": return run(destructive[action]);
      case "channel.member_role": return run(destructive[action]);
      case "message.delete": return run(destructive[action]);
      case "task.delete": return run(destructive[action]);
      case "doc.delete": return run(destructive[action]);
      default: throw new Error("No MCP approval executor");
    }
  };

  const handle = async (request: Request) => {
    const from = request.headers.get("origin");
    if (from !== null && from !== origin) return Response.json({ error: "Origin denied" }, { status: 403 });
    const c = attach.authenticateCompanion(request.headers.get("authorization"));
    if (!c) return Response.json({ error: "Companion token required" }, {
      status: 401, headers: { "www-authenticate": "Bearer" },
    });
    if (!c.mcpEnabled) {
      authority.audit(c.id, c.ownerId, "authority.mcp_deny", undefined, { reason: "MCP access not granted" });
      return Response.json({ error: "MCP access not granted; attach a new companion" }, { status: 403 });
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const server = new McpServer({ name: "simpul", version: "1.0.0" }, {
      instructions: "Simpul workspace. Use channel.list to find granted conversations. Destructive requests require the human owner's approval in Simpul. Tools cannot approve requests or control a viewer.",
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true, maxRequestBodySize: Math.ceil(MAX_DOC_BYTES / 3) * 4 + 64 * 1024,
    });
    const actor = c.id;
    const owner = c.ownerId;
    const allowedIds = () => db.query<{ id: string }, [string, string]>(`
      SELECT a.channel_id AS id FROM companion_channels a
      JOIN channels ch ON ch.id=a.channel_id AND ch.kind!='dm'
      JOIN channel_members m ON m.channel_id=ch.id AND m.user_id=a.companion_id
      JOIN channel_members o ON o.channel_id=ch.id AND o.user_id=?
      WHERE a.companion_id=?`).all(owner, actor).map(({ id }) => id);
    const spaceActor = (channelId: string) => ({ actorId: actor, channelId, mcp: true });
    const approval = (action: string, args: Record<string, unknown>, channelId: string | null) => {
      const existing = db.query<{ id: string; expires_at: number }, [string, string, string, number]>(
        `SELECT id,expires_at FROM approval_requests WHERE requested_by=? AND action=? AND args_hash=?
         AND expires_at>? AND status='pending' AND mcp=1 LIMIT 1`).get(actor, action, argsHash(args), Date.now());
      if (existing) return { approvalRequired: true, approvalId: existing.id, expiresAt: existing.expires_at };
      const pending = db.query<{ n: number }, [string, number]>(
        "SELECT COUNT(*) AS n FROM approval_requests WHERE requested_by=? AND status='pending' AND expires_at>?")
        .get(actor, Date.now())!.n;
      if (pending >= 25) return { error: "Companion already has 25 pending approvals", status: 429 };
      const found = authority.requestApproval({ action, args, requestedBy: actor, approverId: owner, channelId, mcp: true });
      return { approvalRequired: true, approvalId: found.id, expiresAt: found.expiresAt };
    };
    const tool = <S extends z.ZodObject>(
      action: string, description: string, schema: S,
      run: (a: z.output<S>) => object | Promise<object>, policy = action,
    ) => {
      const tier = tierOf(policy)!;
      const inputSchema: z.ZodObject = schema;
      server.registerTool(action, { description, inputSchema,
        annotations: { readOnlyHint: tier === 1, destructiveHint: tier === 3, openWorldHint: false } }, async (input) => {
        const args = input as z.output<S>;
        const target = typeof args.channelId === "string" ? args.channelId : null;
        const denied = (reason: string, status = 403) => result({ error: reason, status });
        try {
          const record = (response: object) => {
            // Don't retain tool arguments, file bytes, message text or credentials.
            authority.audit(actor, owner, `mcp.${action}`, target ?? undefined,
              { tier, outcome: "error" in response ? "rejected" : "approvalRequired" in response ? "pending" : "ok" });
            return response;
          };
          const dispatch = () => {
            const check = authority.authorizeMcp({ actorId: actor, action: policy, channelId: target });
            return check.allow ? run(args) : { error: check.reason, status: 403 };
          };
          // All synchronous writes authorize and mutate under one SQLite writer lock.
          // Upload rechecks in its own commit transaction after file I/O.
          const response = tier > 1 && policy !== "doc.upload"
            ? db.transaction(() => {
              const value = dispatch();
              if (value instanceof Promise) throw new Error("Unexpected async MCP write");
              return record(value);
            }).immediate()
            : record(await dispatch());
          return result(response);
        } catch (e) {
          console.error(`MCP ${action} failed`, e instanceof Error ? e.name : "unknown error");
          authority.audit(actor, owner, `mcp.${action}`, target ?? undefined, { tier, outcome: "failed" });
          return denied("Tool failed", 500);
        }
      });
    };

    tool("channel.list", "List granted channels/workgroups. Direct messages are private.", z.strictObject({
      kind: z.enum(["channel", "workgroup"]).optional(),
    }), ({ kind }) => {
      const allowed = new Set(allowedIds());
      return { channels: channels.listChannels(actor).filter((ch) => allowed.has(ch.id) && (!kind || ch.kind === kind)) };
    });
    tool("channel.read", "Get granted conversation metadata and roster.", z.strictObject(channel),
      ({ channelId }) => ({ channel: channels.getChannel(channelId, actor), members: channels.members(channelId) }));
    tool("channel.create", "Create a channel or workgroup owned by the human; this token is granted the new conversation.", z.strictObject({
      kind: z.enum(["channel", "workgroup"]), name, topic: z.string().max(280).optional(),
      memberIds: z.array(id).max(200).optional(),
    }), (a) => db.transaction(() => {
      if (a.memberIds?.some((uid) => !human(uid))) return missing("Human member not found");
      const count = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM companion_channels WHERE companion_id=?").get(actor)!.n;
      if (count >= 100) return { error: "Companion already has 100 conversations", status: 422 };
      const r = channels.createChannel({ ...a, creatorId: owner });
      if ("error" in r) return r;
      db.query("INSERT INTO companion_channels VALUES (?,?)").run(actor, r.channel.id);
      channels.addMemberAsSystem(r.channel.id, actor);
      return { channel: r.channel };
    }).immediate());
    tool("channel.update", "Rename a channel or workgroup or change its topic.", z.strictObject({ ...channel, name: name.optional(), topic }),
      ({ channelId, ...patch }) => channels.updateChannel(channelId, actor, patch));
    tool("member.list", "List members of a granted conversation.", z.strictObject(channel),
      ({ channelId }) => ({ members: channels.members(channelId) }));
    tool("member.directory", "Find human users to invite; requires owner/admin in the granted conversation.", z.strictObject({
      ...channel, query: z.string().trim().max(80).optional(), offset: z.int().nonnegative().optional(),
    }), ({ query, offset = 0 }) => {
      const users = channels.listUsers().filter((u) => human(u.id) && (!query || u.name.toLowerCase().includes(query.toLowerCase())));
      return { users: users.slice(offset, offset + 100), nextOffset: users.length > offset + 100 ? offset + 100 : null };
    });
    tool("channel.member_add", "Invite a human as a member. Role changes require approval.", z.strictObject(member),
      ({ channelId, userId }) => human(userId) ? channels.addMember(channelId, owner, userId, "member") : missing("Human member not found"));

    tool("message.list", "Read a page of messages, newest by default.", z.strictObject({
      ...channel, after: z.int().nonnegative().optional(), before: z.int().positive().optional(), limit,
    }), ({ channelId, ...opts }) => channels.listMessages(channelId, actor, opts));
    tool("thread.read", "Read a thread anchored by a message in the conversation.", z.strictObject(messageId),
      (a) => channels.thread(a.channelId, actor, a.messageId), "message.list");
    tool("message.post", "Post a top-level message as the companion.", z.strictObject(posting),
      (a) => channels.postMessage({ ...a, authorId: actor }));
    tool("thread.reply", "Reply in an existing thread as the companion.", z.strictObject({ ...posting, parentId: z.int().positive() }),
      (a) => channels.postMessage({ ...a, authorId: actor }));
    tool("message.edit", "Edit a message authored by this companion.", z.strictObject({ ...messageId, body: text }),
      (a) => channels.changeMessage(a.channelId, actor, a.messageId, a.body));
    tool("message.read_state", "Advance the companion's read cursor for a timeline or thread.", z.strictObject({
      ...channel, messageId: z.int().positive().optional(),
    }), (a) => channels.markRead(a.channelId, actor, a.messageId));
    tool("message.search", "Search messages in one or all granted conversations.", z.strictObject({
      channelId: id.optional(), query: z.string().trim().min(1).max(200),
    }), (a) => channels.search(actor, a.query, a.channelId, allowedIds()));

    tool("sidebar.list", "Read the human owner's personal organization; placements are filtered to granted conversations.", z.strictObject({}), () => {
      const state = sidebar.list(owner);
      const ids = new Set(allowedIds());
      return { ...state, placements: state.placements.filter((p) => ids.has(p.channelId)) };
    });
    tool("group.create", "Create a personal category for channels or workgroups.", groupCreate, (a) => sidebar.createGroup(owner, a));
    tool("group.update", "Rename, collapse, or reorder a personal category.", groupUpdate, (a) => sidebar.updateGroup(owner, a));
    tool("sidebar.update", "Collapse or reorder one of the human owner's sidebar sections.", sectionUpdate, (a) => sidebar.updateSection(owner, a));
    tool("sidebar.move", "Move or reorder a granted conversation in a matching personal category.", channelMove, (a) => {
      if (a.beforeChannelId && !allowedIds().includes(a.beforeChannelId)) return { error: "Anchor not granted", status: 403 };
      return sidebar.move(owner, a);
    }, "sidebar.update");

    tool("task.list", "List a page of tasks in a granted conversation.", z.strictObject({
      ...channel, assigneeId: id.optional(), status, limit, cursor: z.string().min(1).max(2048).optional(),
    }), (a) => tasks.listTasks(actor, a, true));
    tool("task.read", "Read a task and its checklist.", z.strictObject(taskId),
      (a) => taskIn(a.channelId, a.taskId) ? tasks.getTask(actor, a.taskId, true) : missing("Task not found"));
    tool("task.create", "Create a linked task.", z.strictObject({
      ...channel, title, ...taskFields, checklist: z.array(title).max(50).optional(),
    }), (a) => tasks.createTask({ ...a, description: a.description ?? undefined, actorId: actor, mcp: true }));
    tool("task.update", "Update a linked task, including status and assignee.", z.strictObject({
      ...taskId, title: title.optional(), ...taskFields, status,
    }), ({ channelId, taskId, ...a }) => taskIn(channelId, taskId)
      ? tasks.updateTask(actor, taskId, a, true) : missing("Task not found"));
    tool("task.checklist_add", "Add an item to a linked task checklist.", z.strictObject({ ...taskId, title }),
      (a) => taskIn(a.channelId, a.taskId) ? tasks.addChecklist(actor, a.taskId, a.title, true) : missing("Task not found"), "task.checklist");
    tool("task.checklist_toggle", "Set completion on a checklist item.", z.strictObject({ ...taskId, itemId: id, done: z.boolean() }),
      (a) => taskIn(a.channelId, a.taskId) ? tasks.toggleChecklist(actor, a.taskId, a.itemId, a.done, true) : missing("Task not found"), "task.checklist");

    tool("doc.list", "List a page of documents without download capabilities. Use nextBefore to fetch older documents.",
      z.strictObject({ ...channel, before: id.optional(), limit }),
      ({ channelId, ...page }) => docs.listForMcp(channelId, actor, page));
    tool("doc.read", "Read metadata and file bytes (base64 in structuredContent).", z.strictObject(docId),
      (a) => docs.readForMcp(a.channelId, a.docId, actor));
    tool("doc.upload", "Upload a validated document supplied as standard base64.", z.strictObject({
      ...channel, name: z.string().min(1).max(200), mime: z.string().min(1).max(160),
      data: z.base64().min(1).max(Math.ceil(MAX_DOC_BYTES / 3) * 4),
    }), async (a) => {
      const r = await docs.upload({ channelId: a.channelId, uploaderId: actor, name: a.name,
        declaredMime: a.mime, bytes: Buffer.from(a.data, "base64"), mcp: true });
      return "error" in r ? r : { doc: r.doc };
    });

    tool("space.templates", "List Space templates with strict JSON data schemas and examples.", z.strictObject({}),
      () => ({ templates: spaceCatalog() }));
    tool("space.list", "List Spaces in a granted conversation.", z.strictObject(channel), (a) => spaces.list(spaceActor(a.channelId)));
    tool("space.read", "Read a Space version, including template data and server-rendered HTML.", z.strictObject(version), (a) => {
      const r = spaces.get(spaceActor(a.channelId), a.spaceId, a.version);
      return "error" in r ? r : { space: r.space, html: renderSpace(r.space) };
    });
    tool("space.versions", "List historical Space versions.", z.strictObject({ ...spaceId, before: spaceVersion.optional() }),
      (a) => spaces.versions(spaceActor(a.channelId), a.spaceId, a.before), "space.read");
    tool("space.create", "Create a Space from strictly validated template data.", z.strictObject({ ...channel, content: spaceContent }),
      (a) => spaces.create(spaceActor(a.channelId), a.content as SpaceContent));
    tool("space.update", "Save a new Space version if the current version still matches.", z.strictObject({
      ...spaceId, expectedVersion: spaceVersion, content: spaceContent,
    }), (a) => spaces.revise(spaceActor(a.channelId), a.spaceId, a.expectedVersion, { content: a.content as SpaceContent }));
    tool("space.rollback", "Copy an old Space version to a new version, retaining history.", z.strictObject({
      ...spaceId, expectedVersion: spaceVersion, version: spaceVersion,
    }), (a) => spaces.revise(spaceActor(a.channelId), a.spaceId, a.expectedVersion, { version: a.version }));
    tool("space.share", "Post an authenticated link to an immutable Space version in its conversation.", z.strictObject(version),
      (a) => spaces.share(spaceActor(a.channelId), a.spaceId, a.version));
    tool("space.present", "Announce a Space version to the conversation. Viewers choose whether to open it.", z.strictObject(version),
      (a) => spaces.present(spaceActor(a.channelId), a.spaceId, a.version, "channel"));

    tool("channel.delete", "Request human approval to delete a conversation and its contents.", destructive["channel.delete"].schema,
      (a) => approval("channel.delete", a, a.channelId));
    tool("group.delete", "Request human approval to delete a personal category; conversations are kept.", destructive["group.delete"].schema,
      (a) => sidebar.ownedGroup(owner, a.groupId) ? approval("group.delete", a, null) : missing("Group not found"));
    tool("channel.member_remove", "Request human approval to remove a human member.", destructive["channel.member_remove"].schema,
      (a) => channels.isMember(a.channelId, a.userId) && human(a.userId)
        ? approval("channel.member_remove", a, a.channelId) : missing("Human member not found"));
    tool("channel.member_role", "Request human approval to change a member's role.", destructive["channel.member_role"].schema,
      (a) => channels.isMember(a.channelId, a.userId) && human(a.userId)
        ? approval("channel.member_role", a, a.channelId) : missing("Human member not found"));
    tool("message.delete", "Request human approval to redact a message.", destructive["message.delete"].schema, (a) => {
      const m = channels.getMessage(a.messageId);
      return m?.channelId === a.channelId && !m.deletedAt ? approval("message.delete", a, a.channelId) : missing("Message not found");
    });
    tool("task.delete", "Request human approval to delete a linked task.", destructive["task.delete"].schema,
      (a) => taskIn(a.channelId, a.taskId) ? approval("task.delete", a, a.channelId) : missing("Task not found"));
    tool("doc.delete", "Request human approval to delete a document.", destructive["doc.delete"].schema,
      (a) => "error" in docs.getDoc(a.docId, actor, a.channelId) ? missing("Document not found") : approval("doc.delete", a, a.channelId));
    tool("approval.status", "Check status of a request made by this companion; does not approve or execute.", z.strictObject({ approvalId: id }),
      (a) => {
        const r = authority.getApproval(a.approvalId);
        if (r?.requestedBy !== actor) return missing("Approval not found");
        return { id: r.id, status: r.status === "pending" && r.expiresAt <= Date.now() ? "expired" : r.status, expiresAt: r.expiresAt };
      });

    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      response.headers.set("cache-control", "no-store");
      return response;
    } finally { await server.close(); }
  };
  return { handle, executeApproved };
}
