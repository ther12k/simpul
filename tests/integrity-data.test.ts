import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { createAuth } from "../src/auth";
import { createChannels } from "../src/channels";
import { createAuthority } from "../src/authority";
import { createEventHub } from "../src/events";
import { createBot } from "../src/bot";
import { createAttach } from "../src/attach";
import { createDocs } from "../src/docs";
import { deleteUserData, deleteChannelData, drainFileDeletions, purgeOld } from "../src/retention";
import { backup, restore } from "../src/backup";

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "simpul-integrity-"));
  const dbPath = join(dir, "workspace.db");
  const db = openDb(dbPath);
  const auth = createAuth(db);
  db.exec("INSERT INTO users VALUES ('u1','Original owner','admin',0),('u2','Other member','member',0)");
  const hub = createEventHub(db);
  const channels = createChannels(db, hub);
  const authority = createAuthority(db);
  const bot = createBot(db, channels, { authority, debounceMs: 0 });
  const attach = createAttach(db, channels, authority);
  const docs = createDocs(db, hub, authority, { dir: join(dir, "files") });
  const channel = channels.createChannel({ kind: "channel", name: "shared", creatorId: "u1", memberIds: ["u2"] });
  if ("error" in channel) throw new Error(channel.error);
  const id = channel.channel.id;
  return { db, auth, channels, authority, bot, attach, docs, dir, dbPath, id,
    close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("history starts at newest window and walks older pages without duplicates", () => {
  const s = workspace();
  try {
    for (let i = 1; i <= 230; i++) s.channels.postMessage({ channelId: s.id, authorId: "u1", body: `message ${i}` });
    const newest = s.channels.listMessages(s.id, "u2", { limit: 100 });
    if (!newest.messages) throw new Error(newest.error);
    expect(newest.messages.map(m => m.id)).toEqual(Array.from({ length: 100 }, (_, i) => 131 + i));
    expect(newest.nextBefore).toBe(131);
    const older = s.channels.listMessages(s.id, "u2", { before: newest.nextBefore!, limit: 100 });
    expect(older.messages?.map(m => m.id)).toEqual(Array.from({ length: 100 }, (_, i) => 31 + i));
    expect(older.nextBefore).toBe(31);
    const oldest = s.channels.listMessages(s.id, "u2", { before: older.nextBefore!, limit: 100 });
    expect(oldest.messages?.map(m => m.id)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(oldest.nextBefore).toBeNull();
    expect(s.channels.listMessages(s.id, "u2", { after: 225, limit: 4 })).toMatchObject({ nextAfter: 229 });
    expect(s.channels.listMessages(s.id, "u2", { after: 10, before: 20 })).toMatchObject({ status: 422 });
  } finally { s.close(); }
});

test("deleting a user erases credentials, owned agents, files and replay, preserving anonymized shared threads", async () => {
  const s = workspace();
  try {
    const bot = s.bot.ensureBot("u1")!;
    s.channels.addMemberAsSystem(s.id, bot.id);
    const companion = s.attach.attachCompanion("u1", { name: "Companion", channelIds: [s.id] });
    if ("error" in companion) throw new Error(companion.error);
    const token = await s.auth.sessions.issue({ userId: "u1" });
    const request = new Request("http://localhost:3000", { headers: { cookie: `simpul-session=${token.token}` } });
    s.db.exec(`INSERT INTO passkey_credentials VALUES ('cred','u1','key',0,NULL,0,NULL);
      INSERT INTO model_config_tests VALUES ('test','u1','hash',9999999999999);
      INSERT INTO user_model_configs VALUES ('u1','byok','https://models.example','model','encrypted',0,0)`);
    const root = s.channels.postMessage({ channelId: s.id, authorId: "u1", body: "originalsecret", idempotencyKey: "key" });
    if ("error" in root) throw new Error(root.error);
    s.channels.postMessage({ channelId: s.id, authorId: "u2", body: "remaining reply", parentId: root.message.id });
    s.channels.postMessage({ channelId: s.id, authorId: bot.id, body: "originalbotsecret" });
    const dm = s.channels.createChannel({ kind: "dm", creatorId: "u2", memberIds: ["u1"] });
    const uploaded = await s.docs.upload({ channelId: s.id, uploaderId: "u1", name: "private.txt",
      declaredMime: "text/plain", bytes: new TextEncoder().encode("secret document") });
    if (!uploaded.doc || "error" in dm) throw new Error("Fixture creation failed");
    const path = s.db.query("SELECT storage_path FROM documents").values()[0]![0] as string;
    deleteUserData(s.db, "u1", s.docs.dir);
    expect(await s.auth.sessions.authenticate(request)).toBeNull();
    expect(s.attach.authenticateCompanion(`Bearer ${companion.token}`)).toBeNull();
    expect(s.auth.credentialById("cred")).toBeNull();
    expect(s.attach.getConfig("u1")).toMatchObject({ kind: "luna", hasKey: false });
    expect(s.db.query("SELECT id FROM model_config_tests").all()).toEqual([]);
    expect(s.db.query("SELECT id FROM users ORDER BY id").values()).toEqual([["system:deleted"], ["u2"]]);
    expect(s.channels.getChannel(s.id, "u2")?.myRole).toBe("owner");
    expect(s.channels.channelExists(dm.channel.id)).toBeNull();
    expect(s.channels.thread(s.id, "u2", root.message.id)).toMatchObject({
      parent: { authorName: "Deleted user", body: "[deleted]" }, replies: [{ body: "remaining reply" }],
    });
    expect(s.channels.search("u2", "original").messages).toEqual([]);
    expect(JSON.stringify(s.db.query("SELECT payload FROM stream_events").all())).not.toContain("originalsecret");
    expect(existsSync(join(s.docs.dir, path))).toBe(false);
    expect(s.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { s.close(); }
});

test("retention errors are visible and roll back other DB changes", () => {
  const s = workspace();
  try {
    s.db.exec(`INSERT INTO audit_logs (actor_id,action,at) VALUES ('u1','test',0);
      CREATE TRIGGER retention_failure BEFORE DELETE ON audit_logs
      BEGIN SELECT RAISE(ABORT,'retention blocked'); END;`);
    expect(() => deleteUserData(s.db, "u1", s.docs.dir)).toThrow("retention blocked");
    expect(s.channels.members(s.id).some(m => m.id === "u1")).toBe(true);
    const before = s.db.query("SELECT COUNT(*) FROM stream_events").values();
    expect(() => purgeOld(s.db, 0, Date.now() + 1000)).toThrow("retention blocked");
    expect(s.db.query("SELECT COUNT(*) FROM stream_events").values()).toEqual(before);
  } finally { s.close(); }
});

test("failed file cleanup is reported and stays queued for retry", async () => {
  const s = workspace();
  try {
    const file = await s.docs.upload({ channelId: s.id, uploaderId: "u1", name: "doc.txt", declaredMime: "text/plain",
      bytes: new TextEncoder().encode("saved") });
    expect(file.doc).toBeDefined();
    const path = join(s.docs.dir, s.db.query("SELECT storage_path FROM documents").values()[0]![0] as string);
    rmSync(path); mkdirSync(path);
    expect(() => deleteChannelData(s.db, s.id, s.docs.dir)).toThrow();
    expect(s.channels.channelExists(s.id)).toBeNull();
    expect(s.db.query("SELECT name FROM file_deletions").all()).toHaveLength(1);
    rmSync(path, { recursive: true });
    drainFileDeletions(s.db, s.docs.dir);
    expect(s.db.query("SELECT name FROM file_deletions").all()).toEqual([]);
  } finally { s.close(); }
});

test("invalid restore leaves existing DB and files unchanged", async () => {
  const s = workspace();
  try {
    const doc = await s.docs.upload({ channelId: s.id, uploaderId: "u1", name: "doc.txt", declaredMime: "text/plain",
      bytes: new TextEncoder().encode("verified") });
    expect(doc.doc).toBeDefined();
    const source = join(s.dir, "backup");
    const m = backup(s.dbPath, s.docs.dir, source);
    const target = join(s.dir, "destination.db");
    const files = join(s.dir, "destination-files");
    mkdirSync(files);
    writeFileSync(target, "original database");
    writeFileSync(`${target}-wal`, "original wal");
    writeFileSync(join(files, "original.txt"), "original file");
    writeFileSync(join(source, "files", m.files[0]!.name), "broken");
    expect(() => restore(source, target, files)).toThrow(/hash mismatch/i);
    expect(readFileSync(target, "utf8")).toBe("original database");
    expect(readFileSync(`${target}-wal`, "utf8")).toBe("original wal");
    expect(readFileSync(join(files, "original.txt"), "utf8")).toBe("original file");
  } finally { s.close(); }
});

test("restore requires an exact inventory, even for an extra file with valid bytes", async () => {
  const s = workspace();
  try {
    const doc = await s.docs.upload({ channelId: s.id, uploaderId: "u1", name: "note.txt", declaredMime: "text/plain",
      bytes: new TextEncoder().encode("Referenced content") });
    expect(doc.doc).toBeDefined();
    const source = join(s.dir, "backup");
    const manifest = backup(s.dbPath, s.docs.dir, source);
    const entry = manifest.files[0]!;
    const extra = { ...entry, name: "unreferenced.txt" };
    writeFileSync(join(source, "files", extra.name), readFileSync(join(source, "files", entry.name)));
    writeFileSync(join(source, "manifest.json"), JSON.stringify({ ...manifest, files: [entry, extra] }));
    const target = join(s.dir, "existing.db");
    const files = join(s.dir, "existing-files");
    writeFileSync(target, "original");
    expect(() => restore(source, target, files)).toThrow("Backup inventory differs from database documents");
    expect(readFileSync(target, "utf8")).toBe("original");
    expect(existsSync(files)).toBe(false);
  } finally { s.close(); }
});
