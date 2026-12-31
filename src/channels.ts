import type { Database } from "bun:sqlite";
import { recordEvent, type EventHub, type StreamEvent } from "./events";
import { DELETED_USER, deleteChannelData } from "./retention";

/** Slice 1a: channels/workgroups/DMs, members, messages, threads,
 * mentions, FTS5 search, last_read cursors, idempotency.
 * Deny-default: every read/write requires channel membership. */

export type ChannelKind = "channel" | "workgroup" | "dm";
export type MemberRole = "owner" | "admin" | "member";

export type Channel = {
  id: string; kind: ChannelKind; name: string | null; topic: string | null;
  createdBy: string; createdAt: number; myRole: MemberRole; unread: number; unreadThreads: Record<number, number>;
};
export type Message = {
  id: number; channelId: string; authorId: string; authorName: string;
  parentId: number | null; body: string; mentions: string[]; createdAt: number; deletedAt?: number;
};

export function migrateChannels(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('channel','workgroup','dm')),
      name TEXT, topic TEXT,
      dm_key TEXT UNIQUE,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
      joined_at INTEGER NOT NULL,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id),
      parent_id INTEGER REFERENCES messages(id),
      body TEXT NOT NULL,
      idempotency_key TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS messages_idempotency
      ON messages(author_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel_id, id);
    CREATE INDEX IF NOT EXISTS messages_parent ON messages(parent_id, id);
    CREATE TABLE IF NOT EXISTS message_mentions (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (message_id, user_id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      body, content='messages', content_rowid='id'
    );
    CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF body ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
      INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
    END;
  `);
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM pragma_table_info('messages') WHERE name='deleted_at'").get())
      db.exec("ALTER TABLE messages ADD COLUMN deleted_at INTEGER");
    if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_reads'").get()) return;
    db.exec(`
      CREATE TABLE thread_reads (
        channel_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        last_read_message_id INTEGER NOT NULL,
        PRIMARY KEY (channel_id, user_id, parent_id),
        FOREIGN KEY (channel_id, user_id) REFERENCES channel_members(channel_id, user_id) ON DELETE CASCADE
      );
      CREATE INDEX thread_reads_parent ON thread_reads(parent_id);
      -- Keep replies that were already read under the old shared cursor read.
      INSERT INTO thread_reads
      SELECT m.channel_id, m.user_id, msg.parent_id, MAX(msg.id)
      FROM channel_members m JOIN messages msg ON msg.channel_id = m.channel_id
      WHERE msg.parent_id IS NOT NULL AND msg.id <= m.last_read_message_id
      GROUP BY m.channel_id, m.user_id, msg.parent_id;
    `);
  }).immediate();
  db.transaction(() => {
    if (!db.query(`SELECT 1 FROM messages p JOIN messages m ON m.parent_id=p.id
      WHERE p.parent_id IS NOT NULL LIMIT 1`).get()) return;
    db.exec(`
      CREATE TEMP TABLE nested_replies (id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL);
      INSERT INTO nested_replies
      WITH RECURSIVE ancestors(id, channel_id, ancestor_id) AS (
        SELECT m.id, m.channel_id, p.id FROM messages m
        JOIN messages p ON p.id=m.parent_id AND p.channel_id=m.channel_id
        WHERE p.parent_id IS NOT NULL
        UNION ALL
        SELECT a.id, a.channel_id, p.parent_id FROM ancestors a
        JOIN messages p ON p.id=a.ancestor_id AND p.channel_id=a.channel_id
        WHERE p.parent_id < p.id
      )
      SELECT a.id, p.id FROM ancestors a
      JOIN messages p ON p.id=a.ancestor_id AND p.channel_id=a.channel_id
      WHERE p.parent_id IS NULL;

      -- Keep the read prefix without silently acknowledging formerly unread replies.
      WITH affected AS (SELECT DISTINCT root_id FROM nested_replies),
      replies AS (
        SELECT m.*, m.parent_id AS root_id FROM affected a JOIN messages m ON m.parent_id=a.root_id
        UNION ALL
        SELECT m.*, n.root_id FROM nested_replies n JOIN messages m ON m.id=n.id
      )
      INSERT INTO thread_reads
      SELECT r.channel_id, m.user_id, r.root_id,
        MIN(MAX(COALESCE(t.last_read_message_id, 0)),
          COALESCE(MIN(CASE WHEN r.author_id != m.user_id AND r.id > COALESCE(t.last_read_message_id, 0)
            THEN r.id - 1 END), MAX(r.id)))
      FROM replies r JOIN channel_members m ON m.channel_id=r.channel_id
      LEFT JOIN thread_reads t ON t.channel_id=r.channel_id AND t.user_id=m.user_id AND t.parent_id=r.parent_id
      GROUP BY r.channel_id, m.user_id, r.root_id
      ON CONFLICT(channel_id, user_id, parent_id) DO UPDATE SET last_read_message_id=excluded.last_read_message_id;
      DELETE FROM thread_reads WHERE parent_id IN (SELECT m.parent_id FROM nested_replies n JOIN messages m ON m.id=n.id);
      UPDATE messages AS m SET parent_id=n.root_id FROM nested_replies n WHERE m.id=n.id;
    `);
    if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stream_events'").get()) {
      db.exec(`UPDATE stream_events AS e
        SET payload=json_set(e.payload, '$.message.parentId', n.root_id)
        FROM nested_replies n
        WHERE e.type IN ('message.created', 'mention') AND json_extract(e.payload, '$.message.id')=n.id`);
    }
    db.exec("DROP TABLE nested_replies");
  }).immediate();
}

const channelRow = (r: any): Channel => {
  const { 0: unreadTimeline = 0, ...unreadThreads } = JSON.parse(r.unread_by_parent) as Record<number, number>;
  return {
    id: r.id, kind: r.kind, name: r.display_name, topic: r.topic,
    createdBy: r.created_by, createdAt: r.created_at, myRole: r.my_role,
    unread: Object.values(unreadThreads).reduce((sum, n) => sum + n, unreadTimeline),
    unreadThreads,
  };
};

export function createChannels(db: Database, hub?: EventHub) {
  migrateChannels(db);
  let onMessage: ((message: Message) => void) | undefined;

  const membership = (channelId: string, userId: string) =>
    db.query("SELECT role, last_read_message_id FROM channel_members WHERE channel_id = ? AND user_id = ?")
      .get(channelId, userId) as { role: MemberRole; last_read_message_id: number } | null;

  const channelExists = (channelId: string) =>
    db.query("SELECT id, kind FROM channels WHERE id = ?").get(channelId) as
      { id: string; kind: ChannelKind } | null;

  const channelSelect = `SELECT c.*, m.role AS my_role,
        CASE WHEN c.kind = 'dm' THEN (SELECT u.name FROM channel_members peer
          JOIN users u ON u.id = peer.user_id WHERE peer.channel_id = c.id AND peer.user_id != m.user_id
          LIMIT 1) ELSE c.name END AS display_name,
        (SELECT json_group_object(parent, total) FROM (
          SELECT COALESCE(msg.parent_id, 0) AS parent, COUNT(*) AS total
          FROM messages msg
          LEFT JOIN thread_reads t ON t.channel_id = c.id AND t.user_id = m.user_id AND t.parent_id = msg.parent_id
          WHERE msg.channel_id = c.id AND msg.author_id != m.user_id AND msg.deleted_at IS NULL
            AND msg.id > CASE WHEN msg.parent_id IS NULL THEN m.last_read_message_id
                              ELSE COALESCE(t.last_read_message_id, 0) END
          GROUP BY msg.parent_id
        )) AS unread_by_parent
      FROM channels c JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ?`;
  const getChannel = (channelId: string, userId: string): Channel | null => {
    const row = db.query(`${channelSelect} WHERE c.id = ?`).get(userId, channelId) as any;
    return row ? channelRow(row) : null;
  };

  const listChannels = (userId: string): Channel[] =>
    (db.query(`${channelSelect} ORDER BY c.created_at, c.id`).all(userId) as any[]).map(channelRow);

  const members = (channelId: string) =>
    (db.query(`
      SELECT u.id, u.name, m.role, m.joined_at FROM channel_members m
      JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? ORDER BY m.joined_at, u.name`)
      .all(channelId) as any[]).map((r) => ({ id: r.id, name: r.name, role: r.role, joinedAt: r.joined_at }));

  const userExists = (userId: string) =>
    userId !== DELETED_USER && db.query("SELECT id FROM users WHERE id = ?").get(userId) !== null;

  function createChannel(input: {
    kind: ChannelKind; name?: string; topic?: string; creatorId: string; memberIds?: string[];
  }): { channel: Channel; created: boolean } | { error: string; status: number } {
    const memberIds = [...new Set(input.memberIds ?? [])].filter((id) => id !== input.creatorId);
    for (const id of memberIds) {
      if (!userExists(id)) return { error: `Unknown user ${id}`, status: 404 };
    }
    if (input.kind === "dm") {
      if (memberIds.length !== 1) return { error: "DM requires exactly one other member", status: 422 };
      const dmKey = [input.creatorId, memberIds[0]!].sort().join(":");
      const existing = db.query("SELECT id FROM channels WHERE dm_key = ?").get(dmKey) as { id: string } | null;
      if (existing) return { channel: getChannel(existing.id, input.creatorId)!, created: false };
      const id = crypto.randomUUID();
      db.transaction(() => {
        db.query("INSERT INTO channels (id,kind,name,topic,dm_key,created_by,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(id, "dm", null, null, dmKey, input.creatorId, Date.now());
        for (const uid of [input.creatorId, memberIds[0]!]) {
          db.query("INSERT INTO channel_members VALUES (?,?,?,?,0)")
            .run(id, uid, uid === input.creatorId ? "owner" : "member", Date.now());
        }
      })();
      const channel = getChannel(id, input.creatorId)!;
      hub?.publish([recordEvent(db, { type: "channel.created", channelId: id, actorId: input.creatorId,
        payload: { channel: { ...channel, name: null } } })]);
      return { channel, created: true };
    }
    if (!input.name?.trim()) return { error: "name required for channel/workgroup", status: 422 };
    const id = crypto.randomUUID();
    db.transaction(() => {
      db.query("INSERT INTO channels (id,kind,name,topic,dm_key,created_by,created_at) VALUES (?,?,?,?,NULL,?,?)")
        .run(id, input.kind, input.name!.trim(), input.topic ?? null, input.creatorId, Date.now());
      db.query("INSERT INTO channel_members VALUES (?,?,?,?,0)").run(id, input.creatorId, "owner", Date.now());
      for (const uid of memberIds) {
        db.query("INSERT INTO channel_members VALUES (?,?,?,?,0)").run(id, uid, "member", Date.now());
      }
    })();
    const channel = getChannel(id, input.creatorId)!;
    hub?.publish([recordEvent(db, { type: "channel.created", channelId: id, actorId: input.creatorId, payload: { channel } })]);
    return { channel, created: true };
  }

  function addMember(channelId: string, inviterId: string, userId: string, role: MemberRole) {
    const channel = channelExists(channelId);
    if (!channel) return { error: "Channel not found", status: 404 };
    const mine = membership(channelId, inviterId);
    if (!mine) return { error: "Not a member", status: 403 };
    if (channel.kind === "dm") return { error: "Cannot add members to a DM", status: 422 };
    if (mine.role !== "owner" && mine.role !== "admin") {
      return { error: "Only owner/admin can invite", status: 403 };
    }
    if (!userExists(userId)) return { error: "User not found", status: 404 };
    if (membership(channelId, userId)) return { error: "Already a member", status: 409 };
    db.query("INSERT INTO channel_members VALUES (?,?,?,?,0)").run(channelId, userId, role, Date.now());
    const member = members(channelId).find((m) => m.id === userId)!;
    hub?.publish([recordEvent(db, { type: "channel.member_added", channelId, actorId: inviterId, payload: { channelId, member } })]);
    return { member };
  }

  const messageRow = (r: any): Message => ({
    id: r.id, channelId: r.channel_id, authorId: r.author_id, authorName: r.author_name,
    parentId: r.parent_id, body: r.body, createdAt: r.created_at,
    ...(r.deleted_at === null ? {} : { deletedAt: r.deleted_at }),
    mentions: (db.query("SELECT user_id FROM message_mentions WHERE message_id = ?")
      .all(r.id) as { user_id: string }[]).map((m) => m.user_id),
  });

  const getMessage = (id: number): Message | null => {
    const row = db.query(`SELECT msg.*, u.name AS author_name FROM messages msg
      JOIN users u ON u.id = msg.author_id WHERE msg.id = ?`).get(id) as any;
    return row ? messageRow(row) : null;
  };

  /** Parse @mentions: token matches a member's name (spaces removed,
   * case-insensitive) or user id. Non-members are never mentioned. */
  function parseMentions(channelId: string, body: string, explicit: string[] = []): string[] {
    const chanMembers = members(channelId);
    const found = new Set<string>();
    for (const token of body.matchAll(/@([A-Za-z0-9_.-]+)/g)) {
      const t = token[1]!.toLowerCase();
      const hit = chanMembers.find(
        (m) => m.name.toLowerCase().replace(/\s+/g, "") === t || m.id.toLowerCase() === t,
      );
      if (hit) found.add(hit.id);
    }
    for (const id of explicit) {
      if (chanMembers.some((m) => m.id === id)) found.add(id);
    }
    return [...found];
  }

  function postMessage(input: {
    channelId: string; authorId: string; body: string;
    parentId?: number; idempotencyKey?: string; mentionUserIds?: string[];
    passive?: boolean;
    beforeDispatch?: (message: Message) => void;
  }): { message: Message; replayed: boolean } | { error: string; status: number } {
    if (!channelExists(input.channelId)) return { error: "Channel not found", status: 404 };
    if (!membership(input.channelId, input.authorId)) return { error: "Not a member", status: 403 };

    let parentId: number | null = null;
    if (input.parentId !== undefined) {
      const parent = db.query("SELECT id, parent_id FROM messages WHERE id = ? AND channel_id = ?")
        .get(input.parentId, input.channelId) as { id: number; parent_id: number | null } | null;
      if (!parent) return { error: "Parent message not in this channel", status: 422 };
      parentId = parent.parent_id ?? parent.id;
    }
    if (input.idempotencyKey) {
      const prior = db.query("SELECT * FROM messages WHERE author_id = ? AND idempotency_key = ?")
        .get(input.authorId, input.idempotencyKey) as any;
      if (prior) {
        if (prior.channel_id !== input.channelId || prior.body !== input.body || prior.parent_id !== parentId) {
          return { error: "Idempotency key reused with different payload", status: 409 };
        }
        return { message: getMessage(prior.id)!, replayed: true };
      }
    }
    const mentions = input.passive ? [] : parseMentions(input.channelId, input.body, input.mentionUserIds);
    let id = 0;
    const pending: StreamEvent[] = [];
    db.transaction(() => {
      const row = db.query(`INSERT INTO messages
        (channel_id, author_id, parent_id, body, idempotency_key, created_at)
        VALUES (?,?,?,?,?,?) RETURNING id`)
        .get(input.channelId, input.authorId, parentId, input.body,
          input.idempotencyKey ?? null, Date.now()) as { id: number };
      id = row.id;
      for (const uid of mentions) {
        db.query("INSERT OR IGNORE INTO message_mentions VALUES (?,?)").run(id, uid);
      }
      const message = getMessage(id)!;
      input.beforeDispatch?.(message);
      if (!input.passive) onMessage?.(message);
      pending.push(recordEvent(db, {
        type: "message.created", channelId: input.channelId, actorId: input.authorId,
        payload: { message },
      }));
      for (const uid of mentions) {
        if (uid === input.authorId) continue;
        pending.push(recordEvent(db, {
          type: "mention", channelId: input.channelId, actorId: input.authorId,
          targetUserId: uid, payload: { message },
        }));
      }
    })();
    hub?.publish(pending);
    return { message: getMessage(id)!, replayed: false };
  }

  function listMessages(channelId: string, userId: string, opts: { after?: number; before?: number; limit?: number } = {}) {
    if (!channelExists(channelId)) return { error: "Channel not found", status: 404 };
    if (!membership(channelId, userId)) return { error: "Not a member", status: 403 };
    if (opts.after !== undefined && opts.before !== undefined) return { error: "Use one message cursor", status: 422 };
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const forward = opts.after !== undefined;
    const rows = db.query(`SELECT msg.*, u.name AS author_name FROM messages msg
      JOIN users u ON u.id = msg.author_id
      WHERE msg.channel_id = ? AND msg.id ${forward ? ">" : "<="} ?
      ORDER BY msg.id ${forward ? "ASC" : "DESC"} LIMIT ?`)
      .all(channelId, opts.after ?? (opts.before === undefined ? Number.MAX_SAFE_INTEGER : opts.before - 1), limit + 1) as any[];
    const page = rows.slice(0, limit);
    if (!forward) page.reverse();
    return { messages: page.map(messageRow),
      nextBefore: !forward && rows.length > limit ? page[0].id as number : null,
      nextAfter: forward && rows.length > limit ? page.at(-1).id as number : null };
  }

  function thread(channelId: string, userId: string, parentId: number) {
    if (!channelExists(channelId)) return { error: "Channel not found", status: 404 };
    if (!membership(channelId, userId)) return { error: "Not a member", status: 403 };
    const target = getMessage(parentId);
    if (!target || target.channelId !== channelId) return { error: "Message not in this channel", status: 404 };
    const parent = target.parentId === null ? target : getMessage(target.parentId)!;
    const rows = db.query(`SELECT msg.*, u.name AS author_name FROM messages msg
      JOIN users u ON u.id = msg.author_id
      WHERE msg.parent_id = ? ORDER BY msg.id ASC`).all(parent.id) as any[];
    return { parent, replies: rows.map(messageRow) };
  }

  // The acknowledged message selects the cursor; omitting it marks only the timeline.
  const markRead = db.transaction((channelId: string, userId: string, messageId?: number) => {
    if (!channelExists(channelId)) return { error: "Channel not found", status: 404 };
    const mine = membership(channelId, userId);
    if (!mine) return { error: "Not a member", status: 403 };
    const message = messageId === undefined
      ? db.query("SELECT COALESCE(MAX(id),0) AS id, NULL AS parent_id FROM messages WHERE channel_id = ? AND parent_id IS NULL")
        .get(channelId) as { id: number; parent_id: null }
      : db.query("SELECT id, parent_id FROM messages WHERE id = ? AND channel_id = ?")
        .get(messageId, channelId) as { id: number; parent_id: number | null } | null;
    if (!message) return { error: "Message not in this channel", status: 422 };

    let next: number;
    if (message.parent_id !== null) {
      const row = db.query(`INSERT INTO thread_reads VALUES (?, ?, ?, ?)
        ON CONFLICT (channel_id, user_id, parent_id) DO UPDATE
        SET last_read_message_id = MAX(thread_reads.last_read_message_id, excluded.last_read_message_id)
        RETURNING last_read_message_id`).get(channelId, userId, message.parent_id, message.id) as { last_read_message_id: number };
      next = row.last_read_message_id;
    } else {
      next = Math.max(mine.last_read_message_id, message.id);
      db.query("UPDATE channel_members SET last_read_message_id = ? WHERE channel_id = ? AND user_id = ?")
        .run(next, channelId, userId);
    }
    return { lastReadMessageId: next, parentId: message.parent_id, unread: getChannel(channelId, userId)!.unread };
  }).immediate;

  function search(userId: string, query: string, channelId?: string, allowed?: readonly string[]) {
    if (allowed && !allowed.length) return { messages: [] as Message[] };
    if (channelId) {
      if (!channelExists(channelId)) return { error: "Channel not found", status: 404 };
      if (!membership(channelId, userId)) return { error: "Not a member", status: 403 };
    }
    // Quote every token: user input can never inject FTS5 operators.
    const tokens = query.split(/\s+/).map((t) => t.replace(/"/g, "")).filter(Boolean);
    if (tokens.length === 0) return { messages: [] as Message[] };
    const match = tokens.map((t) => `"${t}"*`).join(" ");
    const rows = db.query(`SELECT msg.*, u.name AS author_name FROM messages_fts f
      JOIN messages msg ON msg.id = f.rowid
      JOIN users u ON u.id = msg.author_id
      JOIN channel_members m ON m.channel_id = msg.channel_id AND m.user_id = ?
      WHERE messages_fts MATCH ? AND msg.deleted_at IS NULL ${channelId ? "AND msg.channel_id = ?" : ""}
      ${allowed ? "AND msg.channel_id IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY msg.id DESC LIMIT 50`)
      .all(userId, match, ...(channelId ? [channelId] : []), ...(allowed ? [JSON.stringify(allowed)] : [])) as any[];
    return { messages: rows.map(messageRow) };
  }

  const listUsers = () =>
    (db.query("SELECT id, name, role FROM users WHERE id!=? ORDER BY name").all(DELETED_USER) as any[])
      .map((r) => ({ id: r.id, name: r.name, role: r.role }));

  /** Tier3 destructive: caller gated by authority/approval. */
  function deleteChannel(channelId: string) {
    const channel = channelExists(channelId);
    if (!channel) return { error: "Channel not found", status: 404 };
    deleteChannelData(db, channelId);
    return { ok: true, channelId };
  }

  const updateChannel = db.transaction((channelId: string, actorId: string, patch: { name?: string; topic?: string | null }) => {
    db.query("UPDATE channels SET name=COALESCE(?,name),topic=CASE WHEN ? THEN ? ELSE topic END WHERE id=?")
      .run(patch.name ?? null, +(patch.topic !== undefined), patch.topic ?? null, channelId);
    hub?.invalidate({ type: "channel.changed", channelId, actorId });
    return { ok: true };
  }).immediate;

  const changeMember = db.transaction((channelId: string, actorId: string, userId: string, role?: "admin" | "member") => {
    const mine = membership(channelId, actorId);
    const target = membership(channelId, userId);
    if (!target || /^(bot|ext):/.test(userId)) return { error: "Human member not found", status: 404 };
    if (!mine || (mine.role !== "owner" && (mine.role !== "admin" || target.role !== "member" || role !== undefined)) ||
        target.role === "owner" || userId === actorId) return { error: "Cannot change this member", status: 403 };
    if (role) db.query("UPDATE channel_members SET role=? WHERE channel_id=? AND user_id=?").run(role, channelId, userId);
    else db.query("DELETE FROM channel_members WHERE channel_id=? AND user_id=?").run(channelId, userId);
    hub?.invalidate({ type: "channel.changed", actorId, channelId });
    if (!role) hub?.invalidate({ type: "channel.changed", actorId, targetUserId: userId });
    return { ok: true };
  }).immediate;

  const changeMessage = db.transaction((channelId: string, actorId: string, messageId: number, body?: string) => {
    const message = getMessage(messageId);
    if (!message || message.channelId !== channelId || message.deletedAt) return { error: "Message not found", status: 404 };
    if (body !== undefined && message.authorId !== actorId) return { error: "Only the author can edit a message", status: 403 };
    // Keep a redacted thread anchor and prevent historical SSE replay of the removed text.
    db.query("UPDATE messages SET body=?,deleted_at=? WHERE id=?")
      .run(body ?? "[deleted]", body === undefined ? Date.now() : null, messageId);
    if (body === undefined) db.query("DELETE FROM message_mentions WHERE message_id=?").run(messageId);
    const updated = getMessage(messageId)!;
    if (hub) {
      db.query(`UPDATE stream_events SET payload=json_set(payload,'$.message',json(?))
        WHERE channel_id=? AND type IN ('message.created','mention','messages.changed') AND json_extract(payload,'$.message.id')=?`)
        .run(JSON.stringify(updated), channelId, messageId);
      hub.invalidate({ type: "messages.changed", channelId, actorId, payload: { message: updated } });
    }
    return { message: updated };
  }).immediate;

  const isMember = (channelId: string, userId: string) => membership(channelId, userId) !== null;
  /** System membership for attached companions (owner-authorized). */
  function addMemberAsSystem(channelId: string, userId: string) {
    db.query("INSERT OR IGNORE INTO channel_members (channel_id,user_id,role,joined_at) VALUES (?,?, 'member',?)").run(channelId, userId, Date.now());
  }
  function removeMemberAsSystem(channelId: string, userId: string) {
    db.query("DELETE FROM channel_members WHERE channel_id=? AND user_id=?").run(channelId, userId);
  }
  return {
    membership, isMember, addMemberAsSystem, removeMemberAsSystem, channelExists, getChannel, listChannels, members,
    createChannel, addMember, postMessage, listMessages, thread, markRead, search, listUsers,
    deleteChannel, getMessage, updateChannel, changeMember, changeMessage,
    onMessagePosted: (handler: (message: Message) => void) => { onMessage = handler; },
  };
}

export type Channels = ReturnType<typeof createChannels>;
