import type { Database } from "bun:sqlite";

/** Slice 1b: durable SSE stream_events.
 * Events are written in the same SQLite transaction as the change they
 * describe, then fanned out to in-process subscribers. Replay reads the
 * table with a Last-Event-ID cursor. Visibility is deny-default and
 * checked at delivery time (replay and live): a user sees an event only
 * if they are currently a member of its channel and any target matches. */

export type StreamEvent = {
  id: number;
  type: "message.created" | "mention" | "channel.created" | "channel.member_added" | "doc.presented" | "doc.uploaded" |
    "task.changed" | "approval.changed" | "sidebar.changed" | "channel.changed" | "messages.changed" |
    "space.changed" | "space.presented";
  channelId: string | null;
  actorId: string;
  targetUserId: string | null;
  payload: unknown;
  createdAt: number;
};

export function migrateEvents(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stream_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      channel_id TEXT,
      actor_id TEXT NOT NULL,
      target_user_id TEXT,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stream_events_channel ON stream_events(channel_id, id);
    CREATE INDEX IF NOT EXISTS stream_events_target ON stream_events(target_user_id, id);
  `);
}

/** Insert inside caller's transaction; returns the row to publish after commit. */
export function recordEvent(
  db: Database,
  input: { type: StreamEvent["type"]; channelId?: string | null; actorId: string; targetUserId?: string | null; payload: unknown },
): StreamEvent {
  const createdAt = Date.now();
  const row = db.query(`INSERT INTO stream_events
    (type, channel_id, actor_id, target_user_id, payload, created_at)
    VALUES (?,?,?,?,?,?) RETURNING id`)
    .get(input.type, input.channelId ?? null, input.actorId, input.targetUserId ?? null,
      JSON.stringify(input.payload), createdAt) as { id: number };
  return {
    id: row.id, type: input.type, channelId: input.channelId ?? null,
    actorId: input.actorId, targetUserId: input.targetUserId ?? null,
    payload: input.payload, createdAt,
  };
}

const rowToEvent = (r: any): StreamEvent => ({
  id: r.id, type: r.type, channelId: r.channel_id, actorId: r.actor_id,
  targetUserId: r.target_user_id, payload: JSON.parse(r.payload), createdAt: r.created_at,
});

export function createEventHub(db: Database) {
  migrateEvents(db);
  const subscribers = new Set<{ userId: string; send: (e: StreamEvent) => void }>();

  const canSee = (userId: string, e: StreamEvent): boolean => {
    if (e.targetUserId !== null && e.targetUserId !== userId) return false;
    if (!e.channelId) return e.targetUserId === userId;
    return db.query("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?")
      .get(e.channelId, userId) !== null;
  };

  /** Replay durable events after cursor, membership-filtered. */
  function replay(userId: string, afterId: number, limit = 500, throughId = Number.MAX_SAFE_INTEGER): StreamEvent[] {
    const rows = db.query(`SELECT e.* FROM stream_events e
      WHERE e.id > ? AND e.id <= ? AND (
        e.target_user_id IS NULL OR e.target_user_id = ?
      ) AND (
        (e.channel_id IS NULL AND e.target_user_id IS NOT NULL) OR EXISTS (
          SELECT 1 FROM channel_members m
          WHERE m.channel_id = e.channel_id AND m.user_id = ?)
      ) ORDER BY e.id ASC LIMIT ?`)
      .all(afterId, throughId, userId, userId, Math.min(Math.max(limit, 1), 1000)) as any[];
    return rows.map(rowToEvent);
  }

  const latestId = (): number =>
    (db.query("SELECT COALESCE(MAX(id),0) AS id FROM stream_events").get() as { id: number }).id;

  function subscribe(userId: string, send: (e: StreamEvent) => void): () => void {
    const sub = { userId, send };
    subscribers.add(sub);
    return () => { subscribers.delete(sub); };
  }

  /** Fan out after the writing transaction committed. */
  function publish(events: StreamEvent[]): void {
    for (const e of events) {
      for (const sub of subscribers) {
        if (canSee(sub.userId, e)) {
          try { sub.send(e); } catch { /* dead writer: lugas cleanup unsubscribes */ }
        }
      }
    }
  }

  const invalidations = new Set<number>();
  /** Record with the mutation; wake readers only after the outer transaction unwinds. */
  function invalidate(input: {
    type: "task.changed" | "approval.changed" | "sidebar.changed" | "channel.changed" | "messages.changed" |
      "doc.uploaded" | "space.changed" | "space.presented"; actorId: string;
    channelId?: string | null; targetUserId?: string | null; payload?: object;
  }) {
    const { id } = recordEvent(db, { ...input, payload: input.payload ?? {} });
    if (invalidations.size === 0) queueMicrotask(() => {
      const committed = [...invalidations];
      invalidations.clear();
      for (const id of committed) {
        const row = db.query("SELECT * FROM stream_events WHERE id=?").get(id);
        if (row) publish([rowToEvent(row)]);
      }
    });
    invalidations.add(id);
  }

  return { replay, latestId, subscribe, publish, invalidate, canSee, subscriberCount: () => subscribers.size };
}

export type EventHub = ReturnType<typeof createEventHub>;
