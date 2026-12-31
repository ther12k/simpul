import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app";
import { createAuth, ORIGIN } from "../src/auth";
import { MCP_SCOPES, createAuthority } from "../src/authority";
import { createBot, type ModelAdapter } from "../src/bot";
import { createChannels } from "../src/channels";
import { openDb } from "../src/db";
import { createEventHub } from "../src/events";
import { createSpaces } from "../src/spaces";
import { migrateAttach } from "../src/attach";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const brief = { template: "brief", title: "Handoff", data: { summary: "Check the gate", sections: [] } } as const;
const rpcHeaders = { accept: "application/json, text/event-stream", "content-type": "application/json" };

async function fixture() {
  const dir = mkdtempSync(`${tmpdir()}/simpul-tools-`);
  const db = openDb(`${dir}/workspace.db`);
  const previous = process.env.SIMPUL_FILES_DIR;
  process.env.SIMPUL_FILES_DIR = dir;
  let app;
  try { app = createApp(db); }
  finally {
    if (previous === undefined) delete process.env.SIMPUL_FILES_DIR;
    else process.env.SIMPUL_FILES_DIR = previous;
  }
  const server = app.serve({ hostname: "127.0.0.1", port: 0 });
  cleanup.push(() => { server.stop(true); db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec("INSERT INTO users VALUES ('alice','Alice','admin',0),('bob','Bob','member',0),('carol','Carol','member',0)");
  const auth = createAuth(db);
  const session = async (userId: string) => ({ cookie: (await auth.sessions.issue({ userId })).setCookie.split(";")[0]! });
  const alice = await session("alice"), bob = await session("bob"), carol = await session("carol");
  const request = (path: string, session: { cookie: string } = alice, method = "GET", data?: unknown) =>
    fetch(new URL(path, server.url), { method, headers: { ...session, origin: ORIGIN, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data) });
  const write = async (path: string, data: unknown, status = 201, who = alice) => {
    const res = await request(path, who, "POST", data);
    const value = await res.json() as any;
    if (res.status !== status) throw new Error(`${path}: expected ${status}, got ${res.status} ${JSON.stringify(value)}`);
    return value;
  };
  const { channel } = await write("/api/channels", { kind: "channel", name: "Shared", memberIds: ["bob"] });
  const { channel: hidden } = await write("/api/channels", { kind: "workgroup", name: "Unlisted" });
  const { channel: dm } = await write("/api/channels", { kind: "dm", memberIds: ["bob"] });
  const attach = (scopes?: string[], ids = [channel.id]) => write("/api/bot/companions", { name: "Scout", scopes, channelIds: ids });
  const connect = async (token: string) => {
    const client = new Client({ name: "workspace-regression", version: "1.0.0" });
    cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", server.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    const call = async (name: string, args: Record<string, unknown> = {}, ok = true) => {
      const r = await client.callTool({ name, arguments: args });
      if (Boolean(r.isError) === ok) throw new Error(`${name}: unexpected outcome ${JSON.stringify(r)}`);
      return r.structuredContent as Record<string, any>;
    };
    return { client, call };
  };
  return { db, server, request, write, attach, connect, alice, bob, carol,
    channel: channel.id as string, hidden: hidden.id as string, dm: dm.id as string };
}

test("MCP SDK discovery, least-privilege grants, live isolation, legacy separation and revocation", async () => {
  const s = await fixture();
  const { token, companion } = await s.attach();
  const endpoint = new URL("/mcp", s.server.url);
  const raw = (headers: Record<string, string>) => fetch(endpoint, {
    method: "POST", headers: { ...rpcHeaders, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect((await raw({})).status).toBe(401);
  expect((await raw({ ...s.alice })).status).toBe(401);
  expect((await raw({ origin: "https://untrusted.example", authorization: `Bearer ${token}` })).status).toBe(403);
  const { client, call } = await s.connect(token);
  const listed = (await client.listTools()).tools;
  expect(listed.map((t) => t.name)).toEqual(expect.arrayContaining([
    "channel.list", "sidebar.list", "message.search", "thread.reply", "member.list", "task.create",
    "doc.upload", "space.present", "approval.status",
  ]));
  expect(listed.some((t) => /approve|^ui\./.test(t.name))).toBe(false);
  expect(listed.find((t) => t.name === "message.delete")?.annotations?.destructiveHint).toBe(true);
  expect(client.getServerVersion()?.name).toBe("simpul");
  expect((await call("channel.list")).channels.map((c: any) => c.id)).toEqual([s.channel]);
  for (const channelId of [s.hidden, s.dm]) {
    expect(await call("channel.read", { channelId }, false)).toMatchObject({ status: 403 });
    expect(await call("message.post", { channelId, body: "not granted" }, false)).toMatchObject({ status: 403 });
  }
  s.db.query("INSERT INTO channel_members (channel_id,user_id,role,joined_at) VALUES (?,?,'member',0)").run(s.hidden, companion.id);
  await s.write(`/api/channels/${s.hidden}/messages`, { body: "projection hidden" });
  await call("message.post", { channelId: s.channel, body: "projection allowed" });
  expect((await call("message.search", { query: "projection" })).messages.map((m: any) => m.body)).toEqual(["projection allowed"]);
  for (const [action, args] of [
    ["channel.create", { kind: "workgroup", name: "No" }],
    ["task.create", { channelId: s.channel, title: "No" }],
    ["task.list", { channelId: s.channel }],
    ["doc.list", { channelId: s.channel }],
    ["doc.upload", { channelId: s.channel, name: "note.txt", mime: "text/plain", data: "bm90ZQ==" }],
    ["group.create", { kind: "channel", name: "No" }],
    ["space.create", { channelId: s.channel, content: brief }],
    ["space.list", { channelId: s.channel }],
    ["message.delete", { channelId: s.channel, messageId: 1 }],
  ] as const) expect(await call(action, args, false)).toMatchObject({ status: 403 });
  const reader = await s.connect((await s.attach(["read", "task.read", "doc.read", "space.read"])).token);
  expect(await reader.call("task.list", { channelId: s.channel })).toMatchObject({ tasks: [] });
  expect(await reader.call("doc.list", { channelId: s.channel })).toMatchObject({ docs: [] });
  expect(await reader.call("space.list", { channelId: s.channel })).toMatchObject({ spaces: [] });
  expect(await reader.call("space.create", { channelId: s.channel, content: brief }, false)).toMatchObject({ status: 403 });
  expect((await s.request(`/api/approvals/any/approve`, { cookie: "" }, "POST", {})).status).toBe(401);
  const legacy = await s.attach([...MCP_SCOPES]);
  expect((await fetch(new URL("/api/companion/action", s.server.url), {
    method: "POST", headers: { ...rpcHeaders, authorization: `Bearer ${legacy.token}` },
    body: JSON.stringify({ action: "task.create", args: { channelId: s.channel, title: "No" } }),
  })).status).toBe(403);
  s.db.query("DELETE FROM channel_members WHERE channel_id=? AND user_id='alice'").run(s.channel);
  expect((await call("channel.list")).channels).toEqual([]);
  expect(await call("message.list", { channelId: s.channel }, false)).toMatchObject({ status: 403 });
  await s.write(`/api/bot/companions/${companion.id}/revoke`, {}, 200);
  expect((await raw({ authorization: `Bearer ${token}` })).status).toBe(401);
  expect(s.db.query("SELECT action FROM audit_logs WHERE actor_id=? AND owner_id='alice'").values(companion.id).flat())
    .toEqual(expect.arrayContaining(["mcp.message.post", "mcp.message.search", "authority.mcp_deny"]));
});

test("MCP operates channels, groups, messages, tasks, documents, members and Spaces through granted tools", async () => {
  const s = await fixture();
  const { token } = await s.attach([...MCP_SCOPES]);
  const { call } = await s.connect(token);
  const { channel: workgroup } = await call("channel.create", { kind: "workgroup", name: "Dispatch" });
  const cid = { channelId: workgroup.id };
  expect(workgroup).toMatchObject({ kind: "workgroup", myRole: "owner", createdBy: "alice" });
  await call("channel.update", { ...cid, name: "Operations", topic: "Shift work" });
  expect((await call("channel.list", { kind: "workgroup" })).channels).toMatchObject([{ ...workgroup, myRole: "member", name: "Operations", topic: "Shift work" }]);
  expect((await call("member.directory", { ...cid, query: "Carol" })).users).toMatchObject([{ id: "carol" }]);
  await call("channel.member_add", { ...cid, userId: "carol" });
  expect((await call("member.list", cid)).members).toContainEqual(expect.objectContaining({ id: "carol", role: "member" }));
  const { groupId } = await call("group.create", { name: "Shifts", kind: "workgroup" });
  await call("group.update", { groupId, name: "My shifts", collapsed: true });
  await call("sidebar.move", { ...cid, groupId });
  await call("sidebar.update", { kind: "workgroup", direction: "up" });
  expect(await call("sidebar.list")).toMatchObject({ sections: [{ kind: "workgroup" }, { kind: "channel" }, { kind: "dm" }],
    groups: [{ id: groupId, name: "My shifts", collapsed: true }], placements: [{ ...cid, groupId }] });
  expect((await (await s.request("/api/sidebar", s.bob)).json() as any).groups).toEqual([]);
  const { message } = await call("message.post", { ...cid, body: "Third shift", idempotencyKey: "unique" });
  expect(await call("message.post", { ...cid, body: "Third shift", idempotencyKey: "unique" })).toMatchObject({ replayed: true });
  await call("message.edit", { ...cid, messageId: message.id, body: "Night shift" });
  const { message: reply } = await call("thread.reply", { ...cid, parentId: message.id, body: "Ready" });
  expect(await call("thread.read", { ...cid, messageId: reply.id })).toMatchObject({ parent: { body: "Night shift" }, replies: [reply] });
  expect(await call("message.read_state", { ...cid, messageId: reply.id })).toMatchObject({ lastReadMessageId: reply.id });
  expect((await call("message.list", { ...cid, limit: 1 })).messages).toHaveLength(1);
  const { task } = await call("task.create", { ...cid, title: "Gate check", assigneeId: "carol" });
  const t = { ...cid, taskId: task.id };
  const item = (await call("task.checklist_add", { ...t, title: "Read checklist" })).task.checklist[0];
  await call("task.checklist_toggle", { ...t, itemId: item.id, done: true });
  await call("task.update", { ...t, status: "done" });
  expect(await call("task.read", t)).toMatchObject({ task: { status: "done", checklist: [{ done: true }] } });
  expect((await call("task.list", { ...cid, status: "done" })).total).toBe(1);
  expect(await call("task.read", { channelId: s.channel, taskId: task.id }, false)).toMatchObject({ status: 404 });
  const { doc } = await call("doc.upload", { ...cid, name: "handoff.txt", mime: "text/plain", data: "Tm90ZXM=" });
  expect(await call("doc.list", cid)).toEqual({ docs: [doc], nextBefore: null });
  const { doc: secondDoc } = await call("doc.upload", { ...cid, name: "second.txt", mime: "text/plain", data: "Tm90ZXM=" });
  s.db.query("UPDATE documents SET created_at=? WHERE id=?").run(doc.createdAt, secondDoc.id);
  const [olderId, newerId] = [doc.id, secondDoc.id].sort();
  const docsPage = await call("doc.list", { ...cid, limit: 1 });
  expect(docsPage.docs.map((row: { id: string }) => row.id)).toEqual([newerId]);
  expect(docsPage.nextBefore).toBe(newerId);
  const olderDocs = await call("doc.list", { ...cid, before: docsPage.nextBefore, limit: 1 });
  expect(olderDocs.docs.map((row: { id: string }) => row.id)).toEqual([olderId]);
  expect(olderDocs.nextBefore).toBeNull();
  expect(await call("doc.list", { channelId: s.channel, before: docsPage.nextBefore }, false)).toMatchObject({ status: 404 });
  expect(await call("doc.read", { ...cid, docId: doc.id })).toMatchObject({ doc, data: "Tm90ZXM=", encoding: "base64" });
  expect(await call("doc.read", { channelId: s.channel, docId: doc.id }, false)).toMatchObject({ status: 404 });
  expect((await call("space.templates")).templates).toHaveLength(3);
  const { space } = await call("space.create", { ...cid, content: brief });
  const p = { ...cid, spaceId: space.id };
  await call("space.update", { ...p, expectedVersion: 1, content: { ...brief, title: "Revised" } });
  expect(await call("space.rollback", { ...p, expectedVersion: 2, version: 1 })).toMatchObject({ space: { version: 3, title: "Handoff" } });
  expect(await call("space.versions", p)).toMatchObject({ currentVersion: 3, versions: [{ version: 3 }, { version: 2 }, { version: 1 }] });
  expect(await call("space.list", cid)).toMatchObject({ spaces: [{ version: 3 }] });
  expect((await call("space.read", { ...p, version: 2 })).html).toContain("<h1>Revised</h1>");
  expect(await call("space.share", { ...p, version: 1 })).toMatchObject({ link: `/?channel=${workgroup.id}&space=${space.id}&version=1` });
  expect(await call("space.present", { ...p, version: 2 })).toMatchObject({ scope: "channel", space: { version: 2 } });
  await call("space.present", { ...p, scope: "self" }, false);
  const hub = createEventHub(s.db);
  expect(hub.replay("carol", 0).filter((e) => e.type === "space.presented")).toMatchObject([
    { targetUserId: null, payload: { scope: "channel", space: { id: space.id, version: 2 } } },
  ]);
  expect(hub.replay("bob", 0).some((e) => e.type === "space.presented")).toBe(false);
});

test("pre-MCP read/chat grants stay HTTP-only and suggestions need a current explicit grant", async () => {
  const s = await fixture();
  const legacy = await s.attach();
  const enabled = await s.attach(["read", "task.read"]);
  s.db.exec("ALTER TABLE companions DROP COLUMN mcp_enabled");
  migrateAttach(s.db);
  const action = (token: string, action: string, args: object) => fetch(new URL("/api/companion/action", s.server.url), {
    method: "POST", headers: { ...rpcHeaders, authorization: `Bearer ${token}` }, body: JSON.stringify({ action, args }),
  });
  const ping = await fetch(new URL("/mcp", s.server.url), {
    method: "POST", headers: { ...rpcHeaders, authorization: `Bearer ${legacy.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect(ping.status).toBe(403);
  expect((await action(legacy.token, "message.list", { channelId: s.channel })).status).toBe(200);
  const args = { channelId: s.channel, title: "Reviewed handoff" };
  expect((await action(legacy.token, "suggest.task.create", args)).status).toBe(403);
  expect(await (await s.connect(enabled.token)).call("task.list", { channelId: s.channel })).toMatchObject({ tasks: [] });
  const suggester = await s.attach(["read", "suggest.write"]);
  const pending = await action(suggester.token, "suggest.task.create", args);
  expect(pending.status).toBe(202);
  const { approvalId } = await pending.json() as { approvalId: string };
  s.db.query("DELETE FROM principal_scopes WHERE principal_id=? AND scope='suggest.write'").run(suggester.companion.id);
  expect((await s.request(`/api/approvals/${approvalId}/approve`, s.alice, "POST", {})).status).toBe(403);
  expect(s.db.query("SELECT id FROM tasks").all()).toEqual([]);
});

test("destructive MCP calls require exact, one-shot human approvals and recheck current authority", async () => {
  const s = await fixture();
  const { token, companion } = await s.attach([...MCP_SCOPES]);
  const { call } = await s.connect(token);
  const cid = { channelId: s.channel };
  const { task } = await call("task.create", { ...cid, title: "Task for deletion" });
  const { task: otherTask } = await call("task.create", { ...cid, title: "Keep this" });
  const args = { ...cid, taskId: task.id };
  const pending = await call("task.delete", args);
  expect(await call("task.delete", args)).toEqual(pending);
  expect(await call("task.read", args)).toMatchObject({ task });
  expect(await call("approval.status", { approvalId: pending.approvalId })).toMatchObject({ status: "pending" });
  const approve = `/api/approvals/${pending.approvalId}/approve`;
  expect((await s.request(approve, s.bob, "POST", {})).status).toBe(403);
  expect((await fetch(new URL(approve, s.server.url), { method: "POST",
    headers: { authorization: `Bearer ${token}`, origin: ORIGIN } })).status).toBe(401);
  const approval = await s.write(approve, { taskId: otherTask.id }, 200);
  expect(approval.approval.args).toEqual(args);
  expect((await s.request(approve, s.alice, "POST", {})).status).toBe(409);
  expect(await call("approval.status", { approvalId: pending.approvalId })).toMatchObject({ status: "consumed" });
  expect(await call("task.read", args, false)).toMatchObject({ status: 404 });
  expect(await call("task.read", { ...cid, taskId: otherTask.id })).toMatchObject({ task: otherTask });

  const { message } = await call("message.post", { ...cid, body: "Redact me" });
  const { doc } = await call("doc.upload", { ...cid, name: "remove.txt", mime: "text/plain", data: "Ynl0ZXM=" });
  const { groupId } = await call("group.create", { kind: "channel", name: "Temporary" });
  for (const [name, args] of [
    ["message.delete", { ...cid, messageId: message.id }],
    ["doc.delete", { ...cid, docId: doc.id }],
    ["group.delete", { groupId }],
    ["channel.member_role", { ...cid, userId: "bob", role: "admin" }],
    ["channel.member_remove", { ...cid, userId: "bob" }],
  ] as const) {
    const { approvalId } = await call(name, args);
    await s.write(`/api/approvals/${approvalId}/approve`, {}, 200);
  }
  expect(await call("message.search", { ...cid, query: "Redact" })).toEqual({ messages: [] });
  expect(await call("doc.read", { ...cid, docId: doc.id }, false)).toMatchObject({ status: 404 });
  expect((await call("sidebar.list")).groups).toEqual([]);
  expect((await call("member.list", cid)).members.some((m: any) => m.id === "bob")).toBe(false);

  const { approvalId } = await call("channel.delete", cid);
  s.db.query("UPDATE channel_members SET role='member' WHERE channel_id=? AND user_id='alice'").run(s.channel);
  expect((await s.request(`/api/approvals/${approvalId}/approve`, s.alice, "POST", {})).status).toBe(403);
  s.db.query("UPDATE channel_members SET role='owner' WHERE channel_id=? AND user_id='alice'").run(s.channel);
  const revoked = await call("channel.delete", cid);
  const alternate = await s.attach([...MCP_SCOPES]);
  const alt = await s.connect(alternate.token);
  expect(await alt.call("approval.status", { approvalId: revoked.approvalId }, false)).toMatchObject({ status: 404 });
  await s.write(`/api/bot/companions/${companion.id}/revoke`, {}, 200);
  expect((await s.request(`/api/approvals/${revoked.approvalId}/approve`, s.alice, "POST", {})).status).toBe(403);
  expect((await s.request(`/api/channels/${s.channel}`)).status).toBe(200);
  const deletion = await alt.call("channel.delete", cid);
  await s.write(`/api/approvals/${deletion.approvalId}/approve`, {}, 200);
  expect((await s.request(`/api/channels/${s.channel}`)).status).toBe(404);
  expect(s.db.query("SELECT action FROM audit_logs WHERE owner_id='alice'").values().flat()).toEqual(expect.arrayContaining([
    "approval.requested", "approval.consumed", "approval.denied", "mcp.channel.delete",
  ]));
});

test("sidebar APIs persist order and collapse, enforce membership and kind, and isolate users", async () => {
  const s = await fixture();
  const { channel: second } = await s.write("/api/channels", { kind: "channel", name: "Second", memberIds: ["bob"] });
  const { groupId } = await s.write("/api/sidebar/groups", { kind: "channel", name: "Dispatch" });
  const { groupId: other } = await s.write("/api/sidebar/groups", { kind: "channel", name: "Other" });
  await s.write("/api/sidebar/section", { kind: "workgroup", collapsed: true, direction: "up" }, 200);
  await s.write("/api/sidebar/groups/update", { groupId, name: "Renamed", collapsed: true, direction: "down" }, 200);
  await s.write("/api/sidebar/move", { channelId: s.channel, groupId }, 200);
  await s.write("/api/sidebar/move", { channelId: second.id, groupId, beforeChannelId: s.channel }, 200);
  await s.write("/api/sidebar/move", { channelId: s.hidden, groupId }, 422);
  await s.write("/api/sidebar/move", { channelId: s.dm, groupId }, 422);
  await s.write("/api/sidebar/move", { channelId: s.hidden, groupId: null }, 404, s.bob);
  await s.write("/api/sidebar/move", { channelId: s.channel, groupId }, 404, s.bob);
  await s.write("/api/sidebar/groups/update", { groupId, name: "No" }, 404, s.bob);
  expect(await (await s.request("/api/sidebar")).json()).toMatchObject({
    sections: [{ kind: "workgroup", collapsed: true }, { kind: "channel" }, { kind: "dm" }],
    groups: [{ id: other }, { id: groupId, name: "Renamed", collapsed: true }],
    placements: [{ channelId: second.id, groupId }, { channelId: s.channel, groupId }],
  });
  expect(await (await s.request("/api/sidebar", s.bob)).json()).toMatchObject({ groups: [], placements: [] });
  expect((await s.request(`/api/sidebar/groups/${groupId}`, s.alice, "DELETE")).status).toBe(200);
  expect(await (await s.request("/api/sidebar")).json()).toMatchObject({ placements: [
    { channelId: second.id, groupId: null }, { channelId: s.channel, groupId: null },
  ] });
  expect((await s.request(`/api/channels/${s.channel}`, s.bob)).status).toBe(200);
  expect(createEventHub(s.db).replay("bob", 0).some((e) => e.type === "sidebar.changed")).toBe(false);
});

test("Space HTML and history enforce channel access, strict templates, CSP, and immutable versions", async () => {
  const s = await fixture();
  const path = `/api/channels/${s.channel}/spaces`;
  const payload = `<script>alert('bad')</script><img src="https://outside.example/">`;
  const { space } = await s.write(path, { ...brief, data: { ...brief.data, summary: payload } });
  const resource = `${path}/${space.id}`;
  await s.write(path, { ...brief, html: payload }, 422);
  await s.write(path, { ...brief, template: "custom" }, 422);
  await s.write(resource, { expectedVersion: 1, content: { ...brief, title: "Different" } });
  await s.write(resource, { expectedVersion: 1, content: brief }, 409);
  await s.write(`${resource}/rollback`, { expectedVersion: 2, version: 1 });
  const frame = await s.request(`${resource}/html?version=1`, s.bob);
  expect(frame.status).toBe(200);
  expect(frame.headers.get("content-security-policy")).toContain("sandbox; default-src 'none'");
  expect(frame.headers.get("cache-control")).toBe("private, no-store");
  const html = await frame.text();
  expect(html).toContain("&lt;script&gt;alert");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<img");
  expect((await s.request(`${resource}/html`, s.carol)).status).toBe(403);
  expect((await s.request(`${resource}/html`, { cookie: "" })).status).toBe(401);
  expect(await (await s.request(resource)).json()).toMatchObject({ space: { version: 3, data: { summary: payload } } });
  await s.write(`${resource}/present`, { version: 1, scope: "self" }, 200);
  const hub = createEventHub(s.db);
  expect(hub.replay("alice", 0).filter((e) => e.type === "space.presented")).toMatchObject([{ targetUserId: "alice" }]);
  expect(hub.replay("bob", 0).some((e) => e.type === "space.presented")).toBe(false);
  await s.write(`/api/channels/${s.channel}/delete`, {}, 200);
  expect(s.db.query("SELECT id FROM spaces").all()).toEqual([]);
  expect(s.db.query("SELECT space_id FROM space_versions").all()).toEqual([]);
});

test("personal bot builds, shares and presents a Space from owner instructions", async () => {
  const s = await fixture();
  const hub = createEventHub(s.db);
  const channels = createChannels(s.db, hub);
  const authority = createAuthority(s.db, { hub });
  const spaces = createSpaces(s.db, channels, authority, hub);
  let turn = 0;
  const adapter: ModelAdapter = { async chat({ user, tools }) {
    switch (turn++) {
      case 0:
        expect(tools).toContain("space.templates");
        return { toolCalls: [{ id: "catalog", name: "space.templates", args: {} }] };
      case 1:
        expect(tools).toContain("space.create");
        return { toolCalls: [{ id: "build", name: "space.create", args: { content: brief } }] };
      case 2: {
        const envelope = JSON.parse(user.slice("Tool results:\n".length));
        expect(envelope.instruction).toMatchObject({ provenance: "owner_instruction", body: "Build and present a handoff" });
        expect(envelope.results[0]).toEqual({ tool: "space.create", provenance: "tool_acknowledgment",
          result: { space: { id: expect.any(String), channelId: s.channel, version: 1 } } });
        const spaceId = envelope.results[0].result.space.id;
        return { toolCalls: [{ id: "share", name: "space.share", args: { spaceId } },
          { id: "present", name: "space.present", args: { spaceId, scope: "self" } }] };
      }
      default:
        expect(user).not.toContain(brief.title);
        expect(user).not.toContain(brief.data.summary);
        return {};
    }
  } };
  const bot = createBot(s.db, channels, { authority, spaces, adapter, debounceMs: 0, maxToolCalls: 5 });
  const profile = bot.ensureBot("alice")!;
  channels.addMemberAsSystem(s.channel, profile.id);
  channels.onMessagePosted(bot.enqueueForMessage);
  channels.postMessage({ channelId: s.channel, authorId: "alice", body: "Build and present a handoff", mentionUserIds: [profile.id] });
  await bot.runPending();
  expect(turn).toBe(4);
  expect(channels.listMessages(s.channel, "alice")).toMatchObject({ messages: [{}, { body: expect.stringContaining("Space: Handoff") }] });
  expect(hub.replay("alice", 0).filter((e) => e.type === "space.presented")).toMatchObject([
    { actorId: profile.id, targetUserId: "alice", payload: { scope: "self", space: { title: "Handoff" } } },
  ]);
  expect(hub.replay("bob", 0).some((e) => e.type === "space.presented")).toBe(false);
});

test("a Space rollback returns only a version acknowledgment to the model", async () => {
  const s = await fixture();
  const path = `/api/channels/${s.channel}/spaces`;
  const { space } = await s.write(path, brief);
  await s.write(`${path}/${space.id}`, { expectedVersion: 1, content: { ...brief, title: "Latest" } });
  const hub = createEventHub(s.db);
  const channels = createChannels(s.db, hub);
  const authority = createAuthority(s.db, { hub });
  const spaces = createSpaces(s.db, channels, authority, hub);
  let turns = 0;
  const bot = createBot(s.db, channels, { authority, spaces, debounceMs: 0, adapter: {
    async chat({ user }) {
      if (!turns++) return { toolCalls: [{ id: "restore", name: "space.rollback",
        args: { spaceId: space.id, expectedVersion: 2, version: 1 } }] };
      expect(user).not.toContain(brief.title);
      expect(user).not.toContain(brief.data.summary);
      expect(JSON.parse(user.slice("Tool results:\n".length)).results[0].result)
        .toEqual({ space: { id: space.id, channelId: s.channel, version: 3 } });
      return {};
    },
  } });
  const profile = bot.ensureBot("alice")!;
  channels.addMemberAsSystem(s.channel, profile.id);
  const posted = channels.postMessage({ channelId: s.channel, authorId: "alice", body: "Restore version one", mentionUserIds: [profile.id] });
  if ("error" in posted) throw new Error(posted.error);
  expect(await bot.runJob(bot.enqueueForMessage(posted.message)[0]!.jobId)).toEqual({ status: "done" });
  expect(turns).toBe(2);
  expect(spaces.get({ channelId: s.channel, actorId: "alice" }, space.id)).toMatchObject({ space: { ...brief, version: 3 } });
});
