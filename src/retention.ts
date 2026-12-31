import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";

export const DELETED_USER = "system:deleted";
const has = (db: Database, table: string) =>
  !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const remove = (db: Database, table: string, where: string, ...args: (string | number)[]) =>
  has(db, table) ? db.query(`DELETE FROM ${table} WHERE ${where}`).run(...args).changes : 0;

/** Persist cleanup with the DB deletion, then unlink only after commit. */
export function drainFileDeletions(db: Database, dir = process.env.SIMPUL_FILES_DIR ?? "data/files") {
  if (db.inTransaction || !has(db, "file_deletions")) return;
  const rows = db.query("SELECT name FROM file_deletions").all() as {name: string}[];
  for (const { name } of rows) {
    if (!name || name === "." || name === ".." || name !== basename(name)) throw new Error("Invalid document storage name");
    rmSync(join(dir, name), { force: true });
    db.query("DELETE FROM file_deletions WHERE name=?").run(name);
  }
}

function removeDocuments(db: Database, column: "channel_id" | "uploader_id" | "id", id: string) {
  if (!has(db, "documents")) return 0;
  const docs = db.query(`SELECT id,storage_path FROM documents WHERE ${column}=?`).all(id) as
    {id: string; storage_path: string}[];
  db.exec("CREATE TABLE IF NOT EXISTS file_deletions (name TEXT PRIMARY KEY)");
  for (const doc of docs) {
    db.query("INSERT OR IGNORE INTO file_deletions VALUES (?)").run(basename(doc.storage_path));
    remove(db, "doc_presentations", "doc_id=?", doc.id);
    remove(db, "stream_events", "json_extract(payload,'$.doc.id')=?", doc.id);
  }
  return remove(db, "documents", `${column}=?`, id);
}

export function deleteDocumentData(db: Database, docId: string) {
  return removeDocuments(db, "id", docId);
}

export function deleteChannelData(db: Database, channelId: string, filesDir?: string) {
  const files = db.transaction(() => {
    const files = removeDocuments(db, "channel_id", channelId);
    if (has(db, "approval_requests")) db.query(`UPDATE approval_requests SET status='failed',result_json=?
      WHERE channel_id=? AND status='pending'`).run(JSON.stringify({ error: "Channel removed" }), channelId);
    if (has(db, "stream_events")) {
      const members = db.query<{ user_id: string }, [string]>("SELECT user_id FROM channel_members WHERE channel_id=?").all(channelId);
      const notify = db.query(`INSERT INTO stream_events (type,actor_id,target_user_id,payload,created_at)
        VALUES ('channel.changed',?,?,'{}',?)`);
      for (const member of members) notify.run(DELETED_USER, member.user_id, Date.now());
    }
    for (const [table, where] of [
      ["bot_job_triggers", "message_id IN (SELECT id FROM messages WHERE channel_id=?)"],
      ["bot_message_hops", "message_id IN (SELECT id FROM messages WHERE channel_id=?)"],
      ["bot_jobs", "channel_id=?"],
      ["stream_events", "channel_id=?"], ["companion_channels", "channel_id=?"],
      ["doc_presentations", "channel_id=?"], ["tasks", "channel_id=?"], ["channels", "id=?"],
    ] as const) remove(db, table, where, channelId);
    return files;
  }).immediate();
  drainFileDeletions(db, filesDir);
  return { deleted: channelId, files };
}

/** Remove credentials, owned agents and private data. Keep shared threads intact. */
export function deleteUserData(db: Database, userId: string, filesDir?: string) {
  if (userId === DELETED_USER || /^(bot|ext):/.test(userId)) throw new Error("Expected a human user");
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM users WHERE id=?").get(userId)) return;
    const owners = has(db, "principals")
      ? db.query("SELECT id FROM principals WHERE owner_id=?").all(userId) as { id: string }[] : [];
    const companions = has(db, "companions")
      ? db.query("SELECT id FROM companions WHERE owner_id=?").all(userId) as { id: string }[] : [];
    const ids = [...new Set([userId, `bot:${userId}`, ...owners.map(p => p.id), ...companions.map(p => p.id)])];
    db.query("INSERT OR IGNORE INTO users VALUES (?, 'Deleted user', 'member', 0)").run(DELETED_USER);
    for (const id of ids) {
      if (has(db, "channels")) {
        const dms = db.query(`SELECT c.id FROM channels c WHERE c.kind='dm' AND (c.created_by=? OR EXISTS
          (SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.user_id=?))`).all(id, id) as {id: string}[];
        for (const dm of dms) deleteChannelData(db, dm.id, filesDir);
        db.query("UPDATE channels SET created_by=? WHERE created_by=?").run(DELETED_USER, id);
      }
      if (has(db, "messages")) {
        remove(db, "bot_jobs", "trigger_message_id IN (SELECT id FROM messages WHERE author_id=?)", id);
        remove(db, "bot_job_triggers", "message_id IN (SELECT id FROM messages WHERE author_id=?)", id);
        remove(db, "bot_message_hops", "message_id IN (SELECT id FROM messages WHERE author_id=?)", id);
        remove(db, "message_mentions", "message_id IN (SELECT id FROM messages WHERE author_id=?)", id);
        db.query("UPDATE messages SET author_id=?,body='[deleted]',idempotency_key=NULL WHERE author_id=?")
          .run(DELETED_USER, id);
      }
      if (has(db, "tasks")) db.query("UPDATE tasks SET assignee_id=NULL WHERE assignee_id=?").run(id);
      removeDocuments(db, "uploader_id", id);
      for (const [table, where] of [
        ["sessions", "json_extract(data,'$.userId')=?"], ["passkey_credentials", "user_id=?"],
        ["pending_registrations", "user_id=?"], ["auth_challenges", "user_id=?"],
        ["channel_members", "user_id=?"], ["message_mentions", "user_id=?"],
        ["user_model_configs", "owner_id=?"], ["model_config_tests", "owner_id=?"],
        ["companion_channels", "companion_id=?"], ["companions", "id=?"],
        ["bot_jobs", "bot_id=?"], ["bot_jobs", "owner_id=?"], ["bot_daily_usage", "owner_id=?"], ["bot_job_triggers", "bot_id=?"],
        ["tasks", "created_by=?"], ["doc_presentations", "presented_by=?"],
        ["principal_scopes", "principal_id=?"], ["stream_events", "actor_id=?"], ["stream_events", "target_user_id=?"],
        ["stream_events", "instr(payload,json_quote(?))>0"],
        ["audit_logs", "actor_id=?"], ["audit_logs", "owner_id=?"], ["audit_logs", "target=?"],
        ["audit_logs", "instr(detail,json_quote(?))>0"],
        ["approval_requests", "requested_by=?"], ["approval_requests", "approver_id=?"],
        ["approval_requests", "instr(args_json,json_quote(?))>0"],
      ] as const) remove(db, table, where, id);
      remove(db, "bot_settings", "key=?", `kill:${id}`);
      remove(db, "principals", "id=?", id);
    }
    for (const id of ids) remove(db, "users", "id=?", id);
    if (has(db, "channel_members")) {
      db.exec(`UPDATE channel_members SET role='owner' WHERE (channel_id,user_id) IN (
        SELECT c.id,(SELECT m.user_id FROM channel_members m WHERE m.channel_id=c.id
          ${has(db, "principals") ? "AND NOT EXISTS (SELECT 1 FROM principals p WHERE p.id=m.user_id AND p.type!='human')" : ""}
          ORDER BY m.role='admin' DESC,m.joined_at,m.user_id LIMIT 1)
        FROM channels c WHERE NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.role='owner')
      )`);
    }
  }).immediate();
  drainFileDeletions(db, filesDir);
  return { deleted: userId };
}

export function purgeOld(db: Database, days = 90, now = Date.now()) {
  if (!Number.isFinite(days) || days < 0) throw new Error("Invalid retention period");
  const cutoff = now - days * 86_400_000;
  return db.transaction(() => {
    let purged = 0;
    for (const [table, column] of [["stream_events", "created_at"], ["audit_logs", "at"]] as const)
      purged += remove(db, table, `${column}<?`, cutoff);
    for (const table of ["auth_challenges", "sessions", "pending_registrations", "model_config_tests"])
      purged += remove(db, table, "expires_at<=?", now);
    return { purged, cutoff };
  }).immediate();
}
