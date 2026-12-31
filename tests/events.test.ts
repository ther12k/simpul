import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, registerPasskey } from "./helpers/authenticator";
import { createAuthority } from "../src/authority";
import { migrateAuth } from "../src/auth";
import { createChannels } from "../src/channels";
import { createEventHub } from "../src/events";
import { createTasks } from "../src/tasks";

process.env.SIMPUL_INVITE_CODE = "test-invite";
const { openDb } = await import("../src/db");
const { createApp } = await import("../src/app");
const { recordEvent } = await import("../src/events");

const db = openDb(join(mkdtempSync(join(tmpdir(), "simpul-events-")), "test.db"));
const app = createApp(db);
let server: ReturnType<typeof app.serve>;
let base: string;
beforeAll(() => { server = app.serve({ port: 0 }); base = String(server.url); });
afterAll(() => server.stop(true));

const post = (path: string, cookie: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { ...authHeaders, cookie }, body: JSON.stringify(body) });

/** Read SSE text until needle appears (or timeout), then cancel. */
async function readUntil(res: Response, needle: string, ms = 5000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  try {
    while (!text.includes(needle) && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("sse timeout")), deadline - Date.now())),
      ]);
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

describe("slice 1b SSE stream_events", () => {
  let rizky = "", budi = "", citra = "", budiId = "", channelId = "";

  test("setup + anon stream 401", async () => {
    expect((await fetch(`${base}api/events`)).status).toBe(401);
    rizky = (await registerPasskey(base, "Rizky")).cookie;
    const b = await registerPasskey(base, "Budi", { inviteCode: "test-invite" });
    budi = b.cookie; budiId = b.body.user.id;
    citra = (await registerPasskey(base, "Citra", { inviteCode: "test-invite" })).cookie;
    const res = await post("api/channels", rizky, { kind: "channel", name: "umum", memberIds: [budiId] });
    channelId = (await res.json() as any).channel.id;
  });

  test("durable replay: member gets message.created + mention, outsider gets neither", async () => {
    const msg = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "Halo @Budi rahasia-gerbang", idempotencyKey: "sse-1" });
    expect(msg.status).toBe(201);
    // Idempotent replay must not duplicate the stream event.
    const again = await post(`api/channels/${channelId}/messages`, rizky,
      { body: "Halo @Budi rahasia-gerbang", idempotencyKey: "sse-1" });
    expect((await again.json() as any).replayed).toBe(true);

    const stream = await fetch(`${base}api/events`, { headers: { cookie: budi } });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const text = await readUntil(stream, "event: ready");
    expect(text).toContain("event: message.created");
    expect(text).toContain("event: mention");
    expect(text).toContain("rahasia-gerbang");
    expect(text.split("rahasia-gerbang").length - 1).toBe(2); // created + mention, no dup
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(ids).toEqual([...ids].sort((a, b) => a - b)); // monotonic

    const blind = await fetch(`${base}api/events`, { headers: { cookie: citra } });
    const blindText = await readUntil(blind, "event: ready");
    expect(blindText).not.toContain("rahasia-gerbang");
    expect(blindText).not.toContain("message.created");
  });

  test("Last-Event-ID cursor: no replay past cursor, header and query", async () => {
    const first = await fetch(`${base}api/events`, { headers: { cookie: budi } });
    const text = await readUntil(first, "event: ready");
    const cursor = JSON.parse(text.split("event: ready\ndata: ")[1]!.split("\n")[0]!).cursor;
    expect(cursor).toBeGreaterThan(0);

    const resumed = await fetch(`${base}api/events`, { headers: { cookie: budi, "last-event-id": String(cursor) } });
    const resumedText = await readUntil(resumed, "event: ready");
    expect(resumedText).not.toContain("rahasia-gerbang");

    const viaQuery = await fetch(`${base}api/events?lastEventId=${cursor}`, { headers: { cookie: budi } });
    expect(await readUntil(viaQuery, "event: ready")).not.toContain("rahasia-gerbang");
  });

  test("live delivery to connected member, not to outsider", async () => {
    const liveBudi = await fetch(`${base}api/events`, { headers: { cookie: budi } });
    const liveCitra = await fetch(`${base}api/events`, { headers: { cookie: citra } });
    // Start reading both before posting.
    const budiText = readUntil(liveBudi, "live-pesan-baru");
    const citraText = readUntil(liveCitra, "event: ready");
    await new Promise((r) => setTimeout(r, 150));
    const msg = await post(`api/channels/${channelId}/messages`, rizky, { body: "live-pesan-baru" });
    expect(msg.status).toBe(201);
    expect(await budiText).toContain("event: message.created");
    expect(await citraText).not.toContain("live-pesan-baru");
  });

  test("SSE pages past 500 visible rows without skips, duplicates, or hidden targeted rows", async () => {
    const cursor = (await (await fetch(`${base}api/events/cursor`, { headers: { cookie: budi } })).json() as any).cursor;
    const ids = db.transaction(() => {
      const visible: number[] = [];
      for (let i = 0; i < 1100; i++) {
        recordEvent(db, { type: "mention", channelId: "previous-channel", actorId: "owner",
          targetUserId: budiId, payload: { withheld: true } });
        visible.push(recordEvent(db, { type: "message.created", channelId, actorId: "owner", payload: { i } }).id);
      }
      return visible;
    })();
    const stream = await fetch(`${base}api/events`, { headers: { cookie: budi, "last-event-id": String(cursor) } });
    const text = await readUntil(stream, "event: ready");
    expect(text).not.toContain("withheld");
    expect([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual(ids);
  });

  test("logout closes existing stream before delivering more workspace data", async () => {
    const cursor = (await (await fetch(`${base}api/events/cursor`, { headers: { cookie: budi } })).json() as any).cursor;
    const stream = await fetch(`${base}api/events?lastEventId=${cursor}`, { headers: { cookie: budi } });
    const received = stream.text();
    expect((await post("api/auth/logout", budi, {})).status).toBe(200);
    expect((await post(`api/channels/${channelId}/messages`, rizky, { body: "after logout" })).status).toBe(201);
    expect(await received).not.toContain("after logout");
  });
});

test("work invalidations hide contents, respect recipients on live and replay, and never fan out rolled-back changes", async () => {
  const local = openDb(":memory:");
  migrateAuth(local);
  local.exec("INSERT INTO users VALUES ('owner','Owner','admin',0),('peer','Peer','member',0),('other','Other','member',0)");
  const hub = createEventHub(local);
  const authority = createAuthority(local, { hub });
  const tasks = createTasks(local, authority, { hub });
  const channels = createChannels(local, hub);
  const created = channels.createChannel({ kind: "channel", name: "private", creatorId: "owner", memberIds: ["peer"] });
  if ("error" in created) throw new Error(created.error);
  const channelId = created.channel.id;
  const cursor = hub.latestId();
  const owner: string[] = [], peer: string[] = [], other: string[] = [];
  hub.subscribe("owner", (e) => owner.push(e.type));
  hub.subscribe("peer", (e) => peer.push(e.type));
  hub.subscribe("other", (e) => other.push(e.type));

  expect(() => local.transaction(() => {
    tasks.createTask({ actorId: "owner", channelId, title: "rolled back" });
    throw new Error("rollback");
  })()).toThrow("rollback");
  await Promise.resolve();
  expect(owner).toEqual([]);

  expect(tasks.createTask({ actorId: "owner", channelId, title: "channel secret" })).toHaveProperty("task");
  const personal = tasks.createTask({ actorId: "owner", assigneeId: "other", title: "personal secret" });
  if ("error" in personal) throw new Error(personal.error);
  const approval = authority.requestApproval({
    action: "channel.delete", args: { channelId, privateNote: "approval secret" },
    requestedBy: "bot:owner", approverId: "owner", channelId,
  });
  expect(authority.reject(approval.id, "owner")).toHaveProperty("approval.status", "rejected");
  await Promise.resolve();
  expect(owner).toEqual(["task.changed", "task.changed", "approval.changed", "approval.changed"]);
  expect(peer).toEqual(["task.changed"]);
  expect(other).toEqual(["task.changed"]);
  for (const user of ["owner", "peer", "other"])
    expect(hub.replay(user, cursor).map((e) => e.payload)).toEqual((user === "owner" ? owner : peer).map(() => ({})));
  channels.removeMemberAsSystem(channelId, "peer");
  expect(hub.replay("peer", cursor)).toEqual([]);
  expect(tasks.updateTask("owner", personal.task.id, { assigneeId: "peer" })).toHaveProperty("task");
  await Promise.resolve();
  expect(peer).toEqual(["task.changed", "task.changed"]);
  expect(other).toEqual(["task.changed", "task.changed"]); // revoke old assignee's cached row
  local.close();
});
