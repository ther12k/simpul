import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannels } from "../src/channels";
import { migrateAuth } from "../src/auth";
import { migrateEvents } from "../src/events";
import { authHeaders, registerPasskey } from "./helpers/authenticator";

process.env.SIMPUL_INVITE_CODE = "test-invite";
const { openDb } = await import("../src/db");
const { createApp } = await import("../src/app");

const dbPath = join(mkdtempSync(join(tmpdir(), "simpul-channels-")), "test.db");
const app = createApp(openDb(dbPath));
let server: ReturnType<typeof app.serve>;
let base: string;
beforeAll(() => { server = app.serve({ port: 0 }); base = String(server.url); });
afterAll(() => server.stop(true));

const post = (path: string, cookie: string, body: unknown, extra: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST", headers: { ...authHeaders, cookie, ...extra }, body: JSON.stringify(body),
  });
const get = (path: string, cookie: string) => fetch(`${base}${path}`, { headers: { cookie } });

describe("slice 1a channels/messages", () => {
  let rizky = "", budi = "", citra = "";
  let rizkyId = "", budiId = "", citraId = "";
  let channelId = "", rootId = 0;

  test("setup: bootstrap admin + two invited members; anon 401", async () => {
    expect((await fetch(`${base}api/channels`)).status).toBe(401);
    const a = await registerPasskey(base, "Rizky");
    rizky = a.cookie; rizkyId = a.body.user.id;
    const b = await registerPasskey(base, "Budi", { inviteCode: "test-invite" });
    expect(b.res.status).toBe(201);
    budi = b.cookie; budiId = b.body.user.id;
    const c = await registerPasskey(base, "Citra", { inviteCode: "test-invite" });
    citra = c.cookie; citraId = c.body.user.id;
    const users = await (await get("api/users", rizky)).json() as any;
    expect(users.users.map((u: any) => u.name).sort()).toEqual(["Budi", "Citra", "Rizky"]);
  });

  test("create channel + workgroup; creator owner; invalid kind/name rejected", async () => {
    const res = await post("api/channels", rizky, { kind: "channel", name: "umum", topic: "Halo" });
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    channelId = body.channel.id;
    expect(body.channel.myRole).toBe("owner");
    expect(body.channel.unread).toBe(0);
    const wg = await post("api/channels", rizky, { kind: "workgroup", name: "WG Solution", memberIds: [budiId] });
    expect(wg.status).toBe(201);
    expect((await wg.json() as any).channel.kind).toBe("workgroup");
    expect((await post("api/channels", rizky, { kind: "channel" })).status).toBe(422);
    expect((await post("api/channels", rizky, { kind: "nope", name: "x" })).status).toBe(422);
    expect((await post("api/channels", rizky, { kind: "channel", name: "x", memberIds: ["ghost"] })).status).toBe(404);
    const mine = await (await get("api/channels", budi)).json() as any;
    expect(mine.channels).toHaveLength(1); // only workgroup, not umum
  });

  test("non-member 403 everywhere (deny-default), unknown channel 404", async () => {
    expect((await get(`api/channels/${channelId}`, budi)).status).toBe(403);
    expect((await get(`api/channels/${channelId}/messages`, budi)).status).toBe(403);
    expect((await post(`api/channels/${channelId}/messages`, budi, { body: "intip" })).status).toBe(403);
    expect((await post(`api/channels/${channelId}/read`, budi, {})).status).toBe(403);
    expect((await get(`api/search?q=halo&channelId=${channelId}`, budi)).status).toBe(403);
    expect((await get("api/channels/does-not-exist", rizky)).status).toBe(404);
  });

  test("invite member: owner invites, duplicate 409, member cannot invite", async () => {
    const res = await post(`api/channels/${channelId}/members`, rizky, { userId: budiId });
    expect(res.status).toBe(201);
    expect((await res.json() as any).member.role).toBe("member");
    expect((await post(`api/channels/${channelId}/members`, rizky, { userId: budiId })).status).toBe(409);
    expect((await post(`api/channels/${channelId}/members`, budi, { userId: citraId })).status).toBe(403);
    expect((await post(`api/channels/${channelId}/members`, rizky, { userId: "ghost" })).status).toBe(404);
    const detail = await (await get(`api/channels/${channelId}`, budi)).json() as any;
    expect(detail.members.map((m: any) => m.name)).toEqual(["Rizky", "Budi"]);
  });

  test("post message with @mention parsed+stored; non-member mention dropped", async () => {
    const res = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "Halo @Budi dan @Citra, rapat gerbang besok" });
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    rootId = body.message.id;
    expect(body.message.mentions).toEqual([budiId]); // Citra not a member
    expect(body.message.authorName).toBe("Rizky");
    const list = await (await get(`api/channels/${channelId}/messages`, budi)).json() as any;
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0].mentions).toEqual([budiId]);
  });

  test("thread reply + thread view; cross-channel parent 422", async () => {
    const res = await post(`api/channels/${channelId}/messages`, budi,
      { body: "Siap, saya bawa dokumennya", parentId: rootId });
    expect(res.status).toBe(201);
    expect((await res.json() as any).message.parentId).toBe(rootId);
    const thread = await (await get(`api/channels/${channelId}/messages/${rootId}/thread`, rizky)).json() as any;
    expect(thread.parent.id).toBe(rootId);
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0].authorName).toBe("Budi");
    const wgList = await (await get("api/channels", rizky)).json() as any;
    const wg = wgList.channels.find((c: any) => c.kind === "workgroup");
    expect((await post(`api/channels/${wg.id}/messages`, rizky,
      { body: "salah kamar", parentId: rootId })).status).toBe(422);
  });

  test("replying to a reply uses the root for storage, idempotency, and unread state", async () => {
    const { channel } = await (await post("api/channels", rizky, {
      kind: "channel", name: "reply routing", memberIds: [budiId],
    })).json() as any;
    const path = `api/channels/${channel.id}`;
    const send = async (body: string, parentId?: number, idempotencyKey?: string) => {
      const res = await post(`${path}/messages`, rizky, { body, parentId, idempotencyKey });
      return { status: res.status, ...(await res.json() as any) };
    };
    const { message: root } = await send("Root");
    const { message: reply } = await send("First reply", root.id);
    const nested = await send("Reply to reply", reply.id, "nested-reply");
    expect(nested).toMatchObject({ status: 201, message: { parentId: root.id } });
    expect(await send("Reply to reply", root.id, "nested-reply")).toMatchObject({
      status: 200, message: { id: nested.message.id, parentId: root.id },
    });
    expect((await send("Different conversation", rootId)).status).toBe(422);
    expect((await send("Missing parent", 999_999)).status).toBe(422);
    for (const target of [root, reply, nested.message]) {
      expect(await (await get(`${path}/messages/${target.id}/thread`, budi)).json()).toMatchObject({
        parent: { id: root.id }, replies: [{ id: reply.id }, { id: nested.message.id }],
      });
    }
    expect(await (await get(path, budi)).json()).toMatchObject({ channel: { unreadThreads: { [root.id]: 2 } } });
    expect(await (await post(`${path}/read`, budi, { messageId: nested.message.id })).json()).toMatchObject({
      parentId: root.id, unread: 1,
    });
  });

  test("unread count + last_read cursor (own messages never unread)", async () => {
    let mine = await (await get("api/channels", budi)).json() as any;
    expect(mine.channels.find((c: any) => c.id === channelId).unread).toBe(1); // Rizky root
    mine = await (await get("api/channels", rizky)).json() as any;
    expect(mine.channels.find((c: any) => c.id === channelId).unread).toBe(1); // Budi reply
    const read = await post(`api/channels/${channelId}/read`, budi, { messageId: rootId });
    expect(read.status).toBe(200);
    expect((await read.json() as any).unread).toBe(0);
    // Cursor never moves backwards.
    const again = await post(`api/channels/${channelId}/read`, budi, {});
    expect((await again.json() as any).lastReadMessageId).toBeGreaterThanOrEqual(rootId);
    expect((await post(`api/channels/${channelId}/read`, budi, { messageId: 99999 })).status).toBe(422);
  });

  test("idempotent replay: same key same message, no duplicate; different payload 409", async () => {
    const first = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "pengumuman penting", idempotencyKey: "announce-1" });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as any;
    const replay = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "pengumuman penting", idempotencyKey: "announce-1" });
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as any;
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.message.id).toBe(firstBody.message.id);
    const conflict = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "beda isi", idempotencyKey: "announce-1" });
    expect(conflict.status).toBe(409);
    const headerKey = await post(`api/channels/${channelId}/messages`, budi,
      { body: "via header" }, { "idempotency-key": "hdr-1" });
    const headerReplay = await post(`api/channels/${channelId}/messages`, budi,
      { body: "via header" }, { "idempotency-key": "hdr-1" });
    expect((await headerReplay.json() as any).message.id)
      .toBe((await headerKey.json() as any).message.id);
    const list = await (await get(`api/channels/${channelId}/messages?limit=200`, rizky)).json() as any;
    expect(list.messages.filter((m: any) => m.body === "pengumuman penting")).toHaveLength(1);
  });

  test("FTS search: member channels only, prefix match, operator injection safe", async () => {
    const hit = await (await get("api/search?q=gerbang", budi)).json() as any;
    expect(hit.messages).toHaveLength(1);
    expect(hit.messages[0].id).toBe(rootId);
    const prefix = await (await get("api/search?q=dokumen", rizky)).json() as any;
    expect(prefix.messages).toHaveLength(1);
    // Citra is member of nothing: sees nothing, even though messages exist.
    const blind = await (await get("api/search?q=gerbang", citra)).json() as any;
    expect(blind.messages).toHaveLength(0);
    const inject = await get(`api/search?q=${encodeURIComponent('" OR *')}`, rizky);
    expect(inject.status).toBe(200);
    expect(((await inject.json()) as any).messages).toHaveLength(0);
  });

  test("DM: create once, second create returns same, cannot add third", async () => {
    const first = await post("api/channels", rizky, { kind: "dm", memberIds: [citraId] });
    expect(first.status).toBe(201);
    const dm = (await first.json() as any).channel;
    const second = await post("api/channels", citra, { kind: "dm", memberIds: [rizkyId] });
    expect(second.status).toBe(200);
    expect((await second.json() as any).channel.id).toBe(dm.id);
    expect((await post(`api/channels/${dm.id}/members`, rizky, { userId: budiId })).status).toBe(422);
    expect((await post("api/channels", rizky, { kind: "dm", memberIds: [] })).status).toBe(422);
    const msg = await post(`api/channels/${dm.id}/messages`, citra, { body: "halo DM" });
    expect(msg.status).toBe(201);
    const mine = await (await get("api/channels", rizky)).json() as any;
    expect(mine.channels.find((c: any) => c.id === dm.id).unread).toBe(1);
  });

  test("read cursors isolate the timeline, each thread, and each member", async () => {
    const created = await post("api/channels", rizky, { kind: "channel", name: "Read scopes", memberIds: [budiId] });
    expect(created.status).toBe(201);
    const { channel: { id } } = await created.json() as any;
    const message = async (body: string, parentId?: number) => {
      const res = await post(`api/channels/${id}/messages`, rizky, { body, parentId });
      expect(res.status).toBe(201);
      return (await res.json() as any).message.id as number;
    };
    const first = await message("First root");
    const second = await message("Second root");
    const reply1 = await message("First thread", first);
    const reply2 = await message("Second thread", second);
    const latest = await message("Latest timeline message");
    const read = (messageId?: number) => post(`api/channels/${id}/read`, budi, { messageId });
    const counts = async (cookie: string) => {
      const data = await (await get("api/channels", cookie)).json() as any;
      return data.channels.find((c: any) => c.id === id);
    };
    expect(await counts(rizky)).toMatchObject({ unread: 0, unreadThreads: {} });
    expect(await counts(budi)).toMatchObject({ unread: 5, unreadThreads: { [first]: 1, [second]: 1 } });
    expect((await post(`api/channels/${id}/read`, citra, { messageId: reply1 })).status).toBe(403);
    expect(await (await read(reply2)).json()).toMatchObject({ parentId: second, lastReadMessageId: reply2, unread: 4 });
    expect(await (await read()).json()).toMatchObject({ parentId: null, lastReadMessageId: latest, unread: 1 });
    expect(await counts(budi)).toMatchObject({ unread: 1, unreadThreads: { [first]: 1 } });
    const newerReply = await message("Another first-thread reply", first);
    expect(await (await read(newerReply)).json()).toMatchObject({ parentId: first, unread: 0 });
    expect(await (await read(reply1)).json()).toMatchObject({ parentId: first, lastReadMessageId: newerReply, unread: 0 });
  });

  test("CSRF: bad origin rejected on channel POST", async () => {
    const res = await fetch(`${base}api/channels`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json", cookie: rizky },
      body: JSON.stringify({ kind: "channel", name: "evil" }),
    });
    expect(res.status).toBe(403);
  });
});

test("thread cursor migration preserves historical reads once and does not acknowledge newer replies", () => {
  const db = openDb(":memory:");
  try {
    migrateAuth(db); migrateEvents(db);
    db.exec("INSERT INTO users VALUES ('author','Author','admin',0),('reader','Reader','member',0)");
    const legacy = createChannels(db);
    const created = legacy.createChannel({ kind: "channel", name: "Legacy", creatorId: "author", memberIds: ["reader"] });
    if ("error" in created) throw new Error(created.error);
    const channelId = created.channel.id;
    const post = (body: string, parentId?: number) => {
      const result = legacy.postMessage({ channelId, authorId: "author", body, parentId });
      if ("error" in result) throw new Error(result.error);
      return result.message.id;
    };
    const parent = post("Root");
    const readReply = post("Old read reply", parent);
    const unreadReply = post("Old unread reply", parent);
    db.exec("DROP TABLE thread_reads");
    db.query("UPDATE channel_members SET last_read_message_id=? WHERE channel_id=? AND user_id='reader'").run(readReply, channelId);
    const upgraded = createChannels(db);
    expect(upgraded.getChannel(channelId, "reader")).toMatchObject({ unread: 1, unreadThreads: { [parent]: 1 } });
    upgraded.markRead(channelId, "reader", post("New timeline message"));
    const restarted = createChannels(db);
    expect(restarted.getChannel(channelId, "reader")).toMatchObject({ unread: 1, unreadThreads: { [parent]: 1 } });
    expect(restarted.markRead(channelId, "reader", unreadReply)).toMatchObject({ unread: 0 });
  } finally {
    db.close();
  }
});

test("migration flattens legacy nested replies and keeps unread replies and replay under the original root", () => {
  const db = openDb(":memory:");
  try {
    migrateAuth(db); migrateEvents(db);
    db.exec("INSERT INTO users VALUES ('author','Author','admin',0),('reader','Reader','member',0)");
    const legacy = createChannels(db);
    const created = legacy.createChannel({ kind: "channel", name: "Legacy", creatorId: "author", memberIds: ["reader"] });
    if ("error" in created) throw new Error(created.error);
    const channelId = created.channel.id;
    const post = (body: string, parentId?: number) => {
      const result = legacy.postMessage({ channelId, authorId: "author", body, parentId });
      if ("error" in result) throw new Error(result.error);
      return result.message;
    };
    const root = post("Root");
    const reply = post("Direct reply", root.id);
    const nested = post("Nested reply", root.id);
    const deeper = post("Deeper reply", root.id);
    db.query("UPDATE messages SET parent_id=? WHERE id=?").run(reply.id, nested.id);
    db.query("UPDATE messages SET parent_id=? WHERE id=?").run(nested.id, deeper.id);
    db.query("UPDATE stream_events SET payload=json_set(payload,'$.message.parentId',?) WHERE json_extract(payload,'$.message.id')=?")
      .run(nested.id, deeper.id);
    legacy.markRead(channelId, "reader", root.id);
    legacy.markRead(channelId, "reader", reply.id);
    legacy.markRead(channelId, "reader", nested.id);
    const upgraded = createChannels(db);
    expect(upgraded.thread(channelId, "reader", nested.id)).toMatchObject({
      parent: { id: root.id },
      replies: [reply, nested, deeper].map(({ id }) => ({ id, parentId: root.id })),
    });
    expect(upgraded.getChannel(channelId, "reader")).toMatchObject({ unread: 1, unreadThreads: { [root.id]: 1 } });
    expect(db.query("SELECT json_extract(payload,'$.message.parentId') FROM stream_events WHERE json_extract(payload,'$.message.id')=?")
      .values(deeper.id)).toEqual([[root.id]]);
    expect(createChannels(db).markRead(channelId, "reader", deeper.id)).toMatchObject({ unread: 0 });
  } finally {
    db.close();
  }
});
