import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { createApp } from "../src/app";
import { backup, restore } from "../src/backup";
import { deleteChannelData, deleteUserData, purgeOld } from "../src/retention";
import { registerPasskey, authHeaders } from "./helpers/authenticator";

const dir = mkdtempSync(join(tmpdir(), "simpul-e2e-"));
const dbPath = join(dir, "simpul.db"), filesDir = join(dir, "files");
process.env.SIMPUL_FILES_DIR = filesDir;
let i = 0;
const replies = [
  { toolCalls: [{ id: "1", name: "task.create", args: { title: "E2E task" } }] },
  { content: "Task created." },
];
const app = createApp(openDb(dbPath), { adapter: { chat: async () => replies[Math.min(i++, 1)]! } as any, debounceMs: 0 });
let server: any, base: string, cookie = "", channelId = "";
let stopWorker: () => void;
const H = () => ({ ...authHeaders, cookie });
beforeAll(() => { server = app.serve({ port: 0 }); base = String(server.url); stopWorker = app.services.startBotWorker(10); });
afterAll(() => { stopWorker(); server.stop(true); });

describe("slice6 E2E acceptance", () => {
  test("passkey -> channel -> message -> bot task -> doc present -> approval", async () => {
    const reg = await registerPasskey(base, "Rizky");
    expect(reg.res.status).toBe(201); cookie = reg.cookie;
    const ch = await (await fetch(`${base}api/channels`, { method: "POST", headers: H(), body: JSON.stringify({ kind: "channel", name: "general" }) })).json() as any;
    channelId = ch.channel.id; expect(channelId).toBeTruthy();
    const botInfo = await (await fetch(`${base}api/bot`, { headers: H() })).json() as any;
    const add = await fetch(`${base}api/channels/${channelId}/members`, { method: "POST", headers: H(), body: JSON.stringify({ userId: botInfo.bot.id }) });
    expect(add.status).toBe(201);
    const msg = await fetch(`${base}api/channels/${channelId}/messages`, { method: "POST", headers: H(), body: JSON.stringify({ body: "@RizkyBot make task" }) });
    expect(msg.status).toBe(201);
    let tasks: any;
    for (let tries = 0; tries < 100; tries++) {
      tasks = await (await fetch(`${base}api/tasks`, { headers: H() })).json();
      if (tasks.tasks.length) break;
      await Bun.sleep(10);
    }
    expect(JSON.stringify(tasks)).toContain("E2E task");
    const fd = new FormData();
    fd.append("file", new File(["# Report\nhello"], "report.md", { type: "text/markdown" }));
    const up = await fetch(`${base}api/channels/${channelId}/docs`, { method: "POST", headers: { origin: authHeaders.origin, cookie }, body: fd });
    expect(up.status).toBe(201);
    const doc = (await up.json() as any).doc;
    const pres = await fetch(`${base}api/docs/${doc.id}/present`, { method: "POST", headers: H(), body: JSON.stringify({ scope: "self" }) });
    expect(pres.status).toBe(200);
    // Tier3 approval: bot channel.delete via approvals list is covered in slice3;
    // here verify approvals endpoint reachable + empty-or-list shape
    const appr = await fetch(`${base}api/approvals`, { headers: H() });
    expect(appr.status).toBe(200);
  });
  test("backup -> corrupt refused -> restore drill", async () => {
    const out = join(dir, "backup1");
    const m = backup(dbPath, filesDir, out);
    expect(m.files.length).toBeGreaterThan(0);
    writeFileSync(join(out, "files", m.files[0].name), "corrupt");
    expect(() => restore(out, join(dir, "r.db"), join(dir, "rfiles"))).toThrow(/hash mismatch/i);
    const out2 = join(dir, "backup2"); backup(dbPath, filesDir, out2);
    restore(out2, join(dir, "r.db"), join(dir, "rfiles"));
    const db = openDb(join(dir, "r.db"));
    expect((db.query("SELECT COUNT(*) c FROM channels").get() as any).c).toBeGreaterThan(0);
    expect(existsSync(join(dir, "rfiles", m.files[0].name))).toBe(true);
    process.env.SIMPUL_FILES_DIR = join(dir, "rfiles");
    const restored = createApp(db).serve({ hostname: "127.0.0.1", port: 0 });
    try {
      const { id } = db.query("SELECT id FROM documents").get() as {id: string};
      const meta = await fetch(new URL(`/api/docs/${id}`, restored.url), { headers: H() });
      expect(meta.status).toBe(200);
      const { doc } = await meta.json() as any;
      const file = await fetch(new URL(doc.url, restored.url));
      expect(file.status).toBe(200);
      expect(await file.text()).toBe("# Report\nhello");
    } finally {
      restored.stop(true); process.env.SIMPUL_FILES_DIR = filesDir; db.close();
    }
  });
  test("retention: purge old + delete channel/user", () => {
    const db = openDb(dbPath);
    expect(purgeOld(db, 0, Date.now() + 1000).purged).toBeGreaterThanOrEqual(0);
    expect(deleteChannelData(db, channelId).deleted).toBe(channelId);
    expect((db.query("SELECT COUNT(*) c FROM channels WHERE id=?").get(channelId) as any).c).toBe(0);
    const uid = (db.query("SELECT id FROM users WHERE name='Rizky'").get() as any).id;
    deleteUserData(db, uid);
    expect((db.query("SELECT COUNT(*) c FROM users WHERE id=?").get(uid) as any).c).toBe(0);
    db.close();
  });
});
