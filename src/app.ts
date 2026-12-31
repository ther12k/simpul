import { defineApp, form, json, problem, route, sse } from "lugas";
import { z } from "zod";
import { journalMode, openDb, recordSmoke } from "./db";
import { createAuth, ORIGIN, type Role } from "./auth";
import { createChannels } from "./channels";
import { createEventHub } from "./events";
import { createBot, type BotOpts } from "./bot";
import { createModelBudget } from "./bot-budget";
import { createAuthority, COMPANION_SCOPES } from "./authority";
import { createTasks } from "./tasks";
import { createDocs, MAX_DOC_BYTES } from "./docs";
import { createAttach, type AttachOpts } from "./attach";
import { drainFileDeletions } from "./retention";
import { channelMove, createSidebar, groupCreate, groupUpdate, sectionUpdate } from "./sidebar";
import { createMcp } from "./mcp";
import { createSpaces, renderSpace } from "./spaces";
import { spaceCatalog, spaceContent, spaceVersion } from "./space-templates";

export const LUGAS_PIN = "fde54d6303853479cc5f5a28da2383538c5a8b32";


const indexHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Simpul</title></head>
<body><div id="root">Simpul loading…</div>
<script type="module" src="/assets/main.js"></script></body></html>`;

const withCookie = (status: number, body: unknown, setCookie: string) =>
  new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", "set-cookie": setCookie },
  });

const registerOptionsBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  inviteCode: z.string().max(200).optional(),
});
const registerVerifyBody = z.object({
  userId: z.string().min(1), challenge: z.string().min(1),
  response: z.object({
    id: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1), attestationObject: z.string().min(1),
      transports: z.array(z.string()).optional(),
    }),
  }),
});
const loginVerifyBody = z.object({
  challenge: z.string().min(1),
  response: z.object({
    id: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1), authenticatorData: z.string().min(1),
      signature: z.string().min(1), userHandle: z.string().nullable().optional(),
    }),
  }),
});

const createChannelBody = z.object({
  kind: z.enum(["channel", "workgroup", "dm"]),
  name: z.string().trim().min(1).max(80).optional(),
  topic: z.string().max(280).optional(),
  memberIds: z.array(z.string().min(1)).max(200).optional(),
});
const addMemberBody = z.object({
  userId: z.string().min(1),
  role: z.enum(["admin", "member"]).optional(),
});
const postMessageBody = z.object({
  body: z.string().trim().min(1).max(8000),
  parentId: z.number().int().positive().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
  mentionUserIds: z.array(z.string().min(1)).max(50).optional(),
});
const readBody = z.object({ messageId: z.number().int().positive().optional() });
const channelParams = z.object({ id: z.string().min(1) });
const taskBody = z.object({
  channelId: z.string().min(1).nullable().optional(),
  title: z.string().trim().min(1).max(280),
  description: z.string().max(4000).nullable().optional(),
  assigneeId: z.string().min(1).nullable().optional(),
  dueAt: z.number().int().positive().nullable().optional(),
  checklist: z.array(z.string().trim().min(1).max(280)).max(50).optional(),
});
const taskPatchBody = z.object({
  title: z.string().trim().min(1).max(280).optional(),
  description: z.string().max(4000).nullable().optional(),
  assigneeId: z.string().min(1).nullable().optional(),
  dueAt: z.number().int().positive().nullable().optional(),
  status: z.enum(["open", "doing", "done", "cancelled"]).optional(),
});
const spaceParams = z.object({ id: z.string().min(1), spaceId: z.string().min(1) });
const spaceVersionQuery = z.object({ version: z.coerce.number().int().positive().optional() });

export function createApp(db = openDb(), botOpts: BotOpts = {}, attachOpts: AttachOpts = {}) {
  const auth = createAuth(db);
  const hub = createEventHub(db);
  const channels = createChannels(db, hub);
  const authority = createAuthority(db, { hub });
  const tasks = createTasks(db, authority, { hub });
  const docs = createDocs(db, hub, authority);
  const budget = botOpts.budget ?? createModelBudget(db, botOpts.now ?? Date.now, botOpts);
  const attach = createAttach(db, channels, authority, { ...attachOpts, budget });
  const sidebar = createSidebar(db, channels, hub);
  const spaces = createSpaces(db, channels, authority, hub);
  const mcp = createMcp({ db, channels, authority, attach, tasks, docs, sidebar, spaces, origin: ORIGIN });
  const bot = createBot(db, channels, { ...botOpts, budget, authority, tasks, docs, spaces,
    adapterFor: botOpts.adapterFor ?? (botOpts.adapter ? undefined : attach.adapterFor) });
  channels.onMessagePosted(bot.enqueueForMessage);
  /** Execute an approved Tier3 action with its stored exact args only. */
  const executeApproved = (action: string, args: Record<string, unknown>, actorId: string, mcpRequester?: string) => {
    if (mcpRequester) {
      const r = mcp.executeApproved(action, args, actorId);
      if ("error" in r) throw new Error(String(r.error));
      return r;
    }
    if (action === "channel.delete") {
      const r = channels.deleteChannel(String(args.channelId ?? ""));
      if ("error" in r) throw new Error(r.error);
      return r;
    }
    if (action === "task.delete") {
      const r = tasks.deleteTask(actorId, String(args.taskId ?? ""));
      if ("error" in r) throw new Error(r.error);
      return r;
    }
    if (action === "channel.create") { // companion suggestion, owner approved
      const input = createChannelBody.parse({ ...args, kind: args.kind ?? "channel" });
      const r = channels.createChannel({ ...input, creatorId: actorId });
      if ("error" in r) throw new Error(r.error);
      return { channelId: r.channel.id };
    }
    if (action === "task.create") {
      const input = taskBody.parse(args);
      const r = tasks.createTask({ ...input, actorId, description: input.description ?? undefined });
      if ("error" in r) throw new Error(r.error);
      return { taskId: r.task.id };
    }
    throw new Error(`No executor for ${action}`);
  };
  const fail = (r: { error?: string; status?: number }) =>
    problem(r.status!, { title: r.error!, status: r.status! });
  const reply = <T extends object>(r: T | { error: string; status: number }, status: 200 | 201 = 200) =>
    "error" in r && "status" in r && typeof r.error === "string" && typeof r.status === "number"
      ? fail({ error: r.error, status: r.status }) : json(status, r);
  const { passkeys, sessions, csrf, authRate } = auth;
  return defineApp({
  services: { startBotWorker: (intervalMs?: number) => {
    drainFileDeletions(db, docs.dir);
    return bot.startWorker(intervalMs);
  } },
  routes: {
    "/": route({
      handler: () =>
        new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } }),
    }),
    "/assets/main.js": route({
      handler: async () => {
        const file = Bun.file("public/assets/main.js");
        if (!(await file.exists())) return problem(404, { title: "Client not built; run bun run build:client", status: 404 });
        return new Response(file, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      },
    }),
    "/health": route({
      handler: () => json(200, { ok: true, app: "simpul", lugas: LUGAS_PIN, journalMode: journalMode(db) }),
    }),
    "/api/auth/status": {
      GET: route({
        handler: async (ctx) => {
          const session = await sessions.authenticate(ctx.request);
          const user = session ? auth.getUser(session.data.userId) : null;
          return json(200, { bootstrap: auth.userCount() === 0, user, origin: ORIGIN });
        },
      }),
    },
    "/api/auth/register/options": {
      POST: route({
        before: [csrf, authRate],
        body: registerOptionsBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof registerOptionsBody>;
          const session = await sessions.authenticate(ctx.request);
          let userId: string, name: string, role: Role, mode: string;
          if (session && auth.getUser(session.data.userId)) {
            // Logged in: add another passkey to own account.
            const user = auth.getUser(session.data.userId)!;
            userId = user.id; name = user.name; role = user.role; mode = "self";
          } else if (auth.userCount() === 0) {
            if (!body.name) return problem(422, { title: "name required", status: 422 });
            userId = crypto.randomUUID(); name = body.name; role = "admin"; mode = "bootstrap";
          } else if (auth.inviteCode && body.inviteCode === auth.inviteCode) {
            if (!body.name) return problem(422, { title: "name required", status: 422 });
            userId = crypto.randomUUID(); name = body.name; role = "member"; mode = "invite";
          } else {
            return problem(403, { title: "Registration closed; invite code required", status: 403 });
          }
          const exclude = db.query("SELECT credential_id FROM passkey_credentials WHERE user_id = ?")
            .all(userId) as { credential_id: string }[];
          const { options, challenge } = await passkeys.registrationOptions({
            userId, userName: name, excludeCredentialIds: exclude.map((r) => r.credential_id),
          });
          // Bind ceremony server-side: client-supplied challenge alone is not trusted.
          db.query("DELETE FROM pending_registrations WHERE expires_at < ?").run(Date.now());
          db.query("INSERT INTO pending_registrations VALUES (?,?,?,?,?,?)")
            .run(challenge, userId, name, role, mode, Date.now() + 300_000);
          return json(200, { options, challenge, userId, mode });
        },
      }),
    },
    "/api/auth/register/verify": {
      POST: route({
        before: [csrf, authRate],
        body: registerVerifyBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof registerVerifyBody>;
          const pending = db.query("SELECT * FROM pending_registrations WHERE challenge = ?")
            .get(body.challenge) as any;
          if (!pending || pending.user_id !== body.userId || Date.now() >= pending.expires_at) {
            return problem(401, { title: "Registration ceremony expired or unknown", status: 401 });
          }
          if (pending.mode === "self") {
            const session = await sessions.authenticate(ctx.request);
            if (session?.data.userId !== pending.user_id) {
              return problem(403, { title: "Session required to add a passkey", status: 403 });
            }
          }
          if (pending.mode === "bootstrap" && auth.userCount() > 0) {
            return problem(409, { title: "Bootstrap already completed", status: 409 });
          }
          let credential;
          try {
            credential = await passkeys.verifyRegistration({
              response: body.response, expectedChallenge: body.challenge,
            });
          } catch {
            return problem(401, { title: "Passkey verification failed", status: 401 });
          }
          // Lugas #586: verify returns server-bound userId; never trust client userId.
          if (credential.userId !== pending.user_id) {
            return problem(401, { title: "Ceremony binding mismatch", status: 401 });
          }
          if (auth.credentialById(credential.credentialId)) {
            return problem(409, { title: "Credential already registered", status: 409 });
          }
          db.transaction(() => {
            if (pending.mode !== "self") {
              // Re-check bootstrap inside the transaction (race: two first users).
              if (pending.mode === "bootstrap" && auth.userCount() > 0) throw new Error("bootstrap-raced");
              db.query("INSERT INTO users (id,name,role,created_at) VALUES (?,?,?,?)")
                .run(pending.user_id, pending.name, pending.role, Date.now());
            }
            db.query(`INSERT INTO passkey_credentials
              (credential_id,user_id,public_key,counter,transports,created_at) VALUES (?,?,?,?,?,?)`)
              .run(credential.credentialId, pending.user_id, credential.publicKey, credential.counter,
                credential.transports ? JSON.stringify(credential.transports) : null, Date.now());
            db.query("DELETE FROM pending_registrations WHERE challenge = ?").run(body.challenge);
          })();
          const issued = await sessions.issue({ userId: pending.user_id });
          return withCookie(201, { ok: true, user: auth.getUser(pending.user_id) }, issued.setCookie);
        },
      }),
    },
    "/api/auth/login/options": {
      POST: route({
        before: [csrf, authRate],
        handler: async () => {
          const { options, challenge } = await passkeys.authenticationOptions();
          return json(200, { options, challenge });
        },
      }),
    },
    "/api/auth/login/verify": {
      POST: route({
        before: [csrf, authRate],
        body: loginVerifyBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof loginVerifyBody>;
          const credential = auth.credentialById(body.response.id);
          if (!credential) return problem(401, { title: "Unknown credential", status: 401 });
          let counter: number;
          try {
            ({ counter } = await passkeys.verifyAuthentication({
              response: body.response, expectedChallenge: body.challenge, credential,
            }));
          } catch {
            return problem(401, { title: "Passkey verification failed", status: 401 });
          }
          db.query("UPDATE passkey_credentials SET counter = ?, last_used_at = ? WHERE credential_id = ?")
            .run(counter, Date.now(), credential.credentialId);
          const issued = await sessions.issue({ userId: credential.userId });
          return withCookie(200, { ok: true, user: auth.getUser(credential.userId) }, issued.setCookie);
        },
      }),
    },
    "/api/auth/logout": {
      POST: route({
        before: [csrf, sessions.guard()],
        handler: async (ctx) => {
          const destroyed = await sessions.destroy(ctx.request);
          return withCookie(200, { ok: true }, destroyed.setCookie);
        },
      }),
    },
    "/api/me": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => {
          const user = auth.getUser(ctx.session!.data.userId);
          if (!user) return problem(401, { title: "Unauthorized", status: 401 });
          return json(200, { user });
        },
      }),
    },
    "/api/users": {
      GET: route({
        before: [sessions.guard()],
        handler: () => json(200, { users: channels.listUsers() }),
      }),
    },
    "/api/channels": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => json(200, { channels: channels.listChannels(ctx.session!.data.userId) }),
      }),
      POST: route({
        before: [csrf, sessions.guard()],
        body: createChannelBody,
        handler: (ctx) => {
          const body = ctx.body as z.infer<typeof createChannelBody>;
          const result = channels.createChannel({ ...body, creatorId: ctx.session!.data.userId });
          if ("error" in result) return fail(result);
          return json(result.created ? 201 : 200, { channel: result.channel });
        },
      }),
    },
    "/api/sidebar": {
      GET: route({ before: [sessions.guard()],
        handler: (ctx) => json(200, sidebar.list(ctx.session!.data.userId)) }),
    },
    "/api/sidebar/section": {
      POST: route({ before: [csrf, sessions.guard()], body: sectionUpdate,
        handler: (ctx) => reply(sidebar.updateSection(ctx.session!.data.userId, ctx.body)) }),
    },
    "/api/sidebar/move": {
      POST: route({ before: [csrf, sessions.guard()], body: channelMove,
        handler: (ctx) => reply(sidebar.move(ctx.session!.data.userId, ctx.body)) }),
    },
    "/api/sidebar/groups": {
      POST: route({ before: [csrf, sessions.guard()], body: groupCreate,
        handler: (ctx) => reply(sidebar.createGroup(ctx.session!.data.userId, ctx.body), 201) }),
    },
    "/api/sidebar/groups/update": {
      POST: route({ before: [csrf, sessions.guard()], body: groupUpdate,
        handler: (ctx) => reply(sidebar.updateGroup(ctx.session!.data.userId, ctx.body)) }),
    },
    "/api/sidebar/groups/:id": {
      DELETE: route({ before: [csrf, sessions.guard()], params: channelParams,
        handler: (ctx) => reply(sidebar.deleteGroup(ctx.session!.data.userId, ctx.params.id)) }),
    },
    "/api/channels/:id": {
      GET: route({
        before: [sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const userId = ctx.session!.data.userId;
          if (!channels.channelExists(ctx.params.id)) return problem(404, { title: "Channel not found", status: 404 });
          const channel = channels.getChannel(ctx.params.id, userId);
          if (!channel) return problem(403, { title: "Not a member", status: 403 });
          return json(200, { channel, members: channels.members(ctx.params.id) });
        },
      }),
    },
    "/api/channels/:id/members": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: addMemberBody,
        handler: (ctx) => {
          const body = ctx.body as z.infer<typeof addMemberBody>;
          const result = channels.addMember(
            ctx.params.id, ctx.session!.data.userId, body.userId, body.role ?? "member",
          );
          if ("error" in result) return fail(result);
          return json(201, { member: result.member });
        },
      }),
    },
    "/api/channels/:id/messages": {
      GET: route({
        before: [sessions.guard()],
        params: channelParams,
        query: z.object({
          after: z.coerce.number().int().min(0).optional(),
          before: z.coerce.number().int().positive().optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
        handler: (ctx) => {
          const result = channels.listMessages(ctx.params.id, ctx.session!.data.userId, ctx.query);
          if ("error" in result) return fail(result);
          return json(200, result);
        },
      }),
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: postMessageBody,
        handler: (ctx) => {
          const body = ctx.body as z.infer<typeof postMessageBody>;
          const headerKey = ctx.request.headers.get("idempotency-key") ?? undefined;
          const result = channels.postMessage({
            channelId: ctx.params.id, authorId: ctx.session!.data.userId, ...body,
            idempotencyKey: body.idempotencyKey ?? headerKey,
          });
          if ("error" in result) return fail(result);
          return json(result.replayed ? 200 : 201, { message: result.message, replayed: result.replayed });
        },
      }),
    },
    "/api/channels/:id/messages/:mid/thread": {
      GET: route({
        before: [sessions.guard()],
        params: z.object({ id: z.string().min(1), mid: z.coerce.number().int().positive() }),
        handler: (ctx) => {
          const result = channels.thread(ctx.params.id, ctx.session!.data.userId, ctx.params.mid);
          if ("error" in result) return fail(result);
          return json(200, { parent: result.parent, replies: result.replies });
        },
      }),
    },
    "/api/channels/:id/read": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: readBody,
        handler: (ctx) => {
          const body = ctx.body as z.infer<typeof readBody>;
          const result = channels.markRead(ctx.params.id, ctx.session!.data.userId, body.messageId);
          if ("error" in result) return fail(result);
          return json(200, result);
        },
      }),
    },
    "/api/bot": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => {
          const id = ctx.session!.data.userId;
          return json(200, { bot: bot.ensureBot(id), personalKilled: bot.killSetting(`bot:${id}`),
            globalKilled: bot.killSetting("global") });
        },
      }),
    },
    "/api/bot/kill": {
      POST: route({
        before: [csrf, sessions.guard()],
        body: z.object({ on: z.boolean(), scope: z.enum(["mine", "global"]).optional() }),
        handler: (ctx) => {
          const userId = ctx.session!.data.userId;
          const body = ctx.body as { on: boolean; scope?: string };
          const me = auth.getUser(userId);
          if (body.scope === "global" && me?.role !== "admin")
            return problem(403, { title: "Admin only", status: 403 });
          bot.setKill(body.scope === "global" ? "global" : `bot:${userId}`, body.on, userId);
          return json(200, { ok: true, killed: bot.killed(`bot:${userId}`) });
        },
      }),
    },
    "/api/bot/audit": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => json(200, { audit: bot.auditLog(ctx.session!.data.userId) }),
      }),
    },
    "/api/channels/:id/delete": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          // Human owner/admin direct = their own approval, audited Tier3.
          const userId = ctx.session!.data.userId;
          const decision = authority.authorize({ actorId: userId, action: "channel.delete",
            channelId: ctx.params.id, requireRole: ["owner", "admin"] });
          if (!decision.allow) return problem(403, { title: decision.reason, status: 403 });
          const r = channels.deleteChannel(ctx.params.id);
          if ("error" in r) return fail(r);
          authority.audit(userId, null, "channel.delete", ctx.params.id);
          return json(200, r);
        },
      }),
    },
    "/api/approvals": {
      GET: route({
        before: [sessions.guard()],
        query: z.object({ status: z.enum(["pending", "consumed", "rejected", "expired", "failed", "history"]).optional() }),
        handler: (ctx) => json(200, { approvals: authority.listApprovals(ctx.session!.data.userId, ctx.query.status ?? "pending") }),
      }),
    },
    "/api/approvals/:id/approve": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const r = authority.approve(ctx.params.id, ctx.session!.data.userId, executeApproved);
          if ("error" in r) return problem(r.status!, { title: r.error, status: r.status! });
          if (r.approval.action === "channel.delete" || r.approval.action === "doc.delete") drainFileDeletions(db, docs.dir);
          return json(200, { approval: r.approval, result: r.result });
        },
      }),
    },
    "/api/approvals/:id/reject": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const r = authority.reject(ctx.params.id, ctx.session!.data.userId);
          if ("error" in r) return problem(r.status!, { title: r.error, status: r.status! });
          return json(200, { approval: r.approval });
        },
      }),
    },
    "/api/tasks": {
      GET: route({
        before: [sessions.guard()],
        query: z.object({ channelId: z.string().min(1).optional(),
          assigneeId: z.string().min(1).optional(),
          status: z.enum(["open", "doing", "done", "cancelled"]).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
          cursor: z.string().min(1).max(2048).optional() }),
        handler: (ctx) => {
          const r = tasks.listTasks(ctx.session!.data.userId, ctx.query);
          if ("error" in r) return fail(r);
          return json(200, r);
        },
      }),
      POST: route({
        before: [csrf, sessions.guard()],
        body: taskBody,
        handler: (ctx) => {
          const r = tasks.createTask({ actorId: ctx.session!.data.userId, ...(ctx.body as any) });
          if ("error" in r) return fail(r);
          return json(201, { task: r.task });
        },
      }),
    },
    "/api/tasks/:id": {
      GET: route({
        before: [sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const r = tasks.getTask(ctx.session!.data.userId, ctx.params.id);
          if ("error" in r) return fail(r);
          return json(200, { task: r.task });
        },
      }),
      PATCH: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: taskPatchBody,
        handler: (ctx) => {
          const r = tasks.updateTask(ctx.session!.data.userId, ctx.params.id, ctx.body as any);
          if ("error" in r) return fail(r);
          return json(200, { task: r.task });
        },
      }),
      DELETE: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const userId = ctx.session!.data.userId;
          const existing = tasks.getTask(userId, ctx.params.id);
          if ("error" in existing) return fail(existing);
          const decision = authority.authorize({ actorId: userId, action: "task.delete",
            channelId: existing.task.channelId });
          if (!decision.allow) return problem(403, { title: decision.reason, status: 403 });
          const r = tasks.deleteTask(userId, ctx.params.id);
          if ("error" in r) return fail(r);
          return json(200, r);
        },
      }),
    },
    "/api/tasks/:id/checklist": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: z.object({ title: z.string().trim().min(1).max(280) }),
        handler: (ctx) => {
          const r = tasks.addChecklist(ctx.session!.data.userId, ctx.params.id, (ctx.body as any).title);
          if ("error" in r) return fail(r);
          return json(201, { task: r.task });
        },
      }),
    },
    "/api/tasks/:id/checklist/:itemId": {
      PATCH: route({
        before: [csrf, sessions.guard()],
        params: z.object({ id: z.string().min(1), itemId: z.string().min(1) }),
        body: z.object({ done: z.boolean() }),
        handler: (ctx) => {
          const r = tasks.toggleChecklist(ctx.session!.data.userId, ctx.params.id,
            ctx.params.itemId, (ctx.body as any).done);
          if ("error" in r) return fail(r);
          return json(200, { task: r.task });
        },
      }),
    },

    "/api/channels/:id/docs": {
      GET: route({
        before: [sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const r = docs.listDocs(ctx.params.id, ctx.session!.data.userId);
          if ("error" in r) return fail(r);
          return json(200, { docs: r.docs });
        },
      }),
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        budget: MAX_DOC_BYTES + 1024 * 1024,
        body: form({ maxFiles: 1, maxFileSize: MAX_DOC_BYTES }),
        handler: async (ctx) => {
          const file = Object.values(ctx.body.files)[0];
          if (!file) return problem(422, { title: "file required", status: 422 });
          const r = await docs.upload({ channelId: ctx.params.id,
            uploaderId: ctx.session!.data.userId, name: file.name,
            declaredMime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
          if ("error" in r) return fail(r);
          return json(201, { doc: r.doc, url: r.url });
        },
      }),
    },
    "/api/docs/:id": {
      GET: route({
        before: [sessions.guard()],
        params: channelParams,
        handler: (ctx) => {
          const r = docs.getDoc(ctx.params.id, ctx.session!.data.userId);
          if ("error" in r) return fail(r);
          return json(200, { doc: r.doc });
        },
      }),
    },
    "/api/docs/:id/present": {
      POST: route({
        before: [csrf, sessions.guard()],
        params: channelParams,
        body: z.object({ scope: z.enum(["self", "channel"]).optional() }),
        handler: (ctx) => {
          const r = docs.present({ docId: ctx.params.id,
            actorId: ctx.session!.data.userId,
            scope: (ctx.body as any).scope ?? "self" });
          if ("error" in r) return fail(r);
          return json(200, r);
        },
      }),
    },
    "/api/spaces/templates": {
      GET: route({ before: [sessions.guard()], handler: () => json(200, { templates: spaceCatalog() }) }),
    },
    "/api/channels/:id/spaces": {
      GET: route({ before: [sessions.guard()], params: channelParams, handler: (ctx) =>
        reply(spaces.list({ actorId: ctx.session!.data.userId, channelId: ctx.params.id })) }),
      POST: route({ before: [csrf, sessions.guard()], params: channelParams, body: spaceContent, handler: (ctx) =>
        reply(spaces.create({ actorId: ctx.session!.data.userId, channelId: ctx.params.id }, ctx.body), 201) }),
    },
    "/api/channels/:id/spaces/:spaceId": {
      GET: route({ before: [sessions.guard()], params: spaceParams, query: spaceVersionQuery, handler: (ctx) =>
        reply(spaces.get({ actorId: ctx.session!.data.userId, channelId: ctx.params.id }, ctx.params.spaceId, ctx.query.version)) }),
      POST: route({ before: [csrf, sessions.guard()], params: spaceParams,
        body: z.strictObject({ expectedVersion: spaceVersion, content: spaceContent }), handler: (ctx) =>
          reply(spaces.revise({ actorId: ctx.session!.data.userId, channelId: ctx.params.id },
            ctx.params.spaceId, ctx.body.expectedVersion, { content: ctx.body.content }), 201) }),
    },
    "/api/channels/:id/spaces/:spaceId/versions": {
      GET: route({ before: [sessions.guard()], params: spaceParams,
        query: z.object({ before: z.coerce.number().int().positive().optional() }), handler: (ctx) =>
          reply(spaces.versions({ actorId: ctx.session!.data.userId, channelId: ctx.params.id }, ctx.params.spaceId, ctx.query.before)) }),
    },
    "/api/channels/:id/spaces/:spaceId/rollback": {
      POST: route({ before: [csrf, sessions.guard()], params: spaceParams,
        body: z.strictObject({ expectedVersion: spaceVersion, version: spaceVersion }), handler: (ctx) =>
          reply(spaces.revise({ actorId: ctx.session!.data.userId, channelId: ctx.params.id },
            ctx.params.spaceId, ctx.body.expectedVersion, { version: ctx.body.version }), 201) }),
    },
    "/api/channels/:id/spaces/:spaceId/share": {
      POST: route({ before: [csrf, sessions.guard()], params: spaceParams,
        body: z.strictObject({ version: spaceVersion.optional() }), handler: (ctx) =>
          reply(spaces.share({ actorId: ctx.session!.data.userId, channelId: ctx.params.id }, ctx.params.spaceId, ctx.body.version)) }),
    },
    "/api/channels/:id/spaces/:spaceId/present": {
      POST: route({ before: [csrf, sessions.guard()], params: spaceParams,
        body: z.strictObject({ version: spaceVersion.optional(), scope: z.enum(["self", "channel"]) }), handler: (ctx) =>
          reply(spaces.present({ actorId: ctx.session!.data.userId, channelId: ctx.params.id },
            ctx.params.spaceId, ctx.body.version, ctx.body.scope)) }),
    },
    "/api/channels/:id/spaces/:spaceId/html": {
      GET: route({ before: [sessions.guard()], params: spaceParams, query: spaceVersionQuery, handler: (ctx) => {
        const r = spaces.get({ actorId: ctx.session!.data.userId, channelId: ctx.params.id }, ctx.params.spaceId, ctx.query.version);
        if ("error" in r) return fail(r);
        return new Response(renderSpace(r.space), { headers: {
          "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store",
          "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
          "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        } });
      } }),
    },
    "/files/:id": {
      GET: route({
        params: channelParams,
        handler: async (ctx) => {
          const url = new URL(ctx.request.url);
          const r = await docs.serveSigned(ctx.params.id,
            url.searchParams.get("u") ?? "",
            Number(url.searchParams.get("exp") ?? NaN),
            url.searchParams.get("sig") ?? "");
          if ("error" in r) return fail(r);
          return new Response(r.file, { headers: {
            "content-type": r.doc.mime,
            "content-disposition": `inline; filename="${r.doc.name.replace(/"/g, "")}"`,
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox; default-src 'none'",
            "cache-control": "private, no-store",
          } });
        },
      }),
    },

    "/api/bot/config": {
      GET: route({ before: [sessions.guard()],
        handler: (ctx) => json(200, { config: attach.getConfig(ctx.session!.data.userId),
          companions: attach.listCompanions(ctx.session!.data.userId) }) }),
    },
    "/api/bot/config/test": {
      POST: route({ before: [csrf, sessions.guard()],
        body: z.object({ baseUrl: z.string().url().max(500), model: z.string().min(1).max(200),
          apiKey: z.string().min(1).max(500) }),
        handler: async (ctx) => {
          const r = await attach.testByok(ctx.session!.data.userId, ctx.body as any);
          if ("error" in r) return fail(r);
          return json(200, r);
        } }),
    },
    "/api/bot/config/byok": {
      POST: route({ before: [csrf, sessions.guard()],
        body: z.object({ baseUrl: z.string().url().max(500), model: z.string().min(1).max(200),
          apiKey: z.string().min(1).max(500), testId: z.string().min(1) }),
        handler: (ctx) => {
          const r = attach.saveByok(ctx.session!.data.userId, ctx.body as any);
          if ("error" in r) return fail(r);
          return json(200, r);
        } }),
    },
    "/api/bot/config/luna": {
      POST: route({ before: [csrf, sessions.guard()],
        handler: (ctx) => json(200, attach.useLuna(ctx.session!.data.userId)) }),
    },
    "/api/bot/companions": {
      POST: route({ before: [csrf, sessions.guard()],
        body: z.object({ name: z.string().trim().min(1).max(80),
          channelIds: z.array(z.string().min(1)).max(100),
          scopes: z.array(z.enum(COMPANION_SCOPES)).max(COMPANION_SCOPES.length).optional() }),
        handler: (ctx) => {
          const r = attach.attachCompanion(ctx.session!.data.userId, ctx.body as any);
          if ("error" in r) return fail(r);
          return json(201, r); // token shown once
        } }),
    },
    "/api/bot/companions/:id/revoke": {
      POST: route({ before: [csrf, sessions.guard()], params: channelParams,
        handler: (ctx) => {
          const r = attach.revokeCompanion(ctx.session!.data.userId, ctx.params.id);
          if ("error" in r) return fail(r);
          return json(200, r);
        } }),
    },
    "/api/companion/channels": {
      GET: route({ handler: (ctx) => {
        const c = attach.authenticateCompanion(ctx.request.headers.get("authorization"));
        if (!c) return problem(401, { title: "Companion token required", status: 401 });
        const decision = authority.authorize({ actorId: c.id, action: "channel.list" });
        if (!decision.allow) return problem(403, { title: decision.reason, status: 403 });
        return json(200, { channels: channels.listChannels(c.id)
          .filter((ch) => c.channelIds.includes(ch.id) && channels.isMember(ch.id, c.ownerId)) });
      } }),
    },
    "/api/companion/action": {
      POST: route({
        body: z.object({ action: z.string().min(1).max(80),
          args: z.record(z.string(), z.unknown()).optional() }),
        handler: (ctx) => {
          const c = attach.authenticateCompanion(ctx.request.headers.get("authorization"));
          if (!c) return problem(401, { title: "Companion token required", status: 401 });
          const body = ctx.body as { action: string; args?: Record<string, unknown> };
          const r = attach.companionAction(c, body.action, body.args ?? {});
          return json(r.status as 200, r.body);
        } }),
    },
    "/mcp": {
      GET: route({ handler: (ctx) => mcp.handle(ctx.request) }),
      POST: route({ handler: (ctx) => mcp.handle(ctx.request) }),
      DELETE: route({ handler: (ctx) => mcp.handle(ctx.request) }),
    },
    "/api/search": {
      GET: route({
        before: [sessions.guard()],
        query: z.object({ q: z.string().min(1).max(200), channelId: z.string().min(1).optional() }),
        handler: (ctx) => {
          const result = channels.search(ctx.session!.data.userId, ctx.query.q, ctx.query.channelId);
          if ("error" in result) return fail(result);
          return json(200, { messages: result.messages });
        },
      }),
    },
    "/api/echo/:id": {
      GET: route({
        params: z.object({ id: z.string().min(1) }),
        handler: ({ params }) => json(200, { id: params.id, echo: true }),
      }),
    },
    "/api/echo": {
      POST: route({
        before: [csrf, sessions.guard()],
        body: z.object({ text: z.string().min(1).max(500) }),
        handler: (ctx) => {
          const text = (ctx.body as { text: string }).text;
          const id = recordSmoke(db, "echo", { text });
          return json(201, { id, text });
        },
      }),
    },
    "/api/events": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => {
          const userId = ctx.session!.data.userId;
          const sessionCurrent = auth.sessionCheck(ctx.request, userId);
          const url = new URL(ctx.request.url);
          const headerCursor = Number(ctx.request.headers.get("last-event-id") ?? NaN);
          const queryCursor = Number(url.searchParams.get("lastEventId") ?? NaN);
          const cursor = Number.isFinite(headerCursor) && headerCursor >= 0
            ? Math.floor(headerCursor)
            : Number.isFinite(queryCursor) && queryCursor >= 0 ? Math.floor(queryCursor) : 0;
          return sse({
            heartbeatMs: 15_000,
            queueByteLimit: 128 * 1024,
            start: (writer) => {
              writer.retry(3000);
              let last = cursor, highWater = cursor;
              let ready = false, pumping = false, closed = false;
              // Live events wake the same durable reader, without an unbounded live buffer.
              const pump = async () => {
                if (closed || pumping) return;
                pumping = true;
                try {
                  do {
                    const through = highWater;
                    const page = hub.replay(userId, last, 500, through);
                    for (const event of page) {
                      if (!sessionCurrent()) { writer.close(); return; }
                      if (hub.canSee(userId, event) && !await writer.sendAwait({
                        id: String(event.id), event: event.type, data: event,
                      })) { writer.close(); return; }
                      last = event.id;
                    }
                    if (page.length < 500) last = Math.max(last, through);
                    if (!ready && last >= replayThrough) {
                      ready = true;
                      if (!await writer.sendAwait({ event: "ready", data: { ok: true, cursor: last } })) return;
                    }
                  } while (!closed && last < highWater);
                } catch (error) {
                  console.error("SSE replay:", error);
                  writer.close();
                } finally { pumping = false; }
              };
              const unsubscribe = hub.subscribe(userId, (e) => {
                if (!sessionCurrent()) { writer.close(); return; }
                highWater = Math.max(highWater, e.id);
                queueMicrotask(() => void pump());
              });
              const replayThrough = highWater = Math.max(cursor, hub.latestId());
              queueMicrotask(() => void pump());
              const check = setInterval(() => {
                if (!sessionCurrent()) { writer.close(); return; }
                highWater = Math.max(highWater, hub.latestId());
                if (last < highWater) void pump();
              }, 1000);
              check.unref();
              return () => { closed = true; clearInterval(check); unsubscribe(); };
            },
          });
        },
      }),
    },
    "/api/events/cursor": {
      GET: route({
        before: [sessions.guard()],
        handler: () => json(200, { cursor: hub.latestId() }),
      }),
    },
    "/api/upload": {
      POST: route({
        before: [csrf, sessions.guard()],
        budget: 6 * 1024 * 1024,
        body: form({ maxFiles: 1, maxFileSize: 5 * 1024 * 1024 }),
        handler: async (ctx) => {
          const file = Object.values(ctx.body.files)[0];
          if (!file) return problem(422, { title: "file required", status: 422 });
          const bytes = new Uint8Array(await file.arrayBuffer());
          const digest = await crypto.subtle.digest("SHA-256", bytes as never);
          const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
          const id = recordSmoke(db, "upload", { name: file.name, size: file.size, sha256 });
          return json(201, { id, name: file.name, size: file.size, type: file.type, sha256 });
        },
      }),
    },
  },
  });
}

export const app = createApp();
export type SimpulApp = ReturnType<typeof createApp>;
export default app;
