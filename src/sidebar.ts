import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Channels } from "./channels";
import type { EventHub } from "./events";

export const sidebarKind = z.enum(["channel", "workgroup", "dm"]);
export const groupKind = z.enum(["channel", "workgroup"]);
export const sidebarId = z.string().min(1).max(160);
export const sidebarName = z.string().trim().min(1).max(80);
export const direction = z.enum(["up", "down"]);
export const groupCreate = z.strictObject({ kind: groupKind, name: sidebarName });
export const groupUpdate = z.strictObject({ groupId: sidebarId, name: sidebarName.optional(),
  collapsed: z.boolean().optional(), direction: direction.optional() });
export const sectionUpdate = z.strictObject({ kind: sidebarKind, collapsed: z.boolean().optional(), direction: direction.optional() });
export const channelMove = z.strictObject({ channelId: sidebarId, groupId: sidebarId.nullable(),
  beforeChannelId: sidebarId.optional() });

export type SidebarKind = z.infer<typeof sidebarKind>;
export type SidebarGroup = { id: string; kind: z.infer<typeof groupKind>; name: string; collapsed: boolean };
export type SidebarState = {
  sections: { kind: SidebarKind; collapsed: boolean }[];
  groups: SidebarGroup[];
  placements: { channelId: string; groupId: string | null }[];
};
export const emptySidebar = (): SidebarState => ({
  sections: sidebarKind.options.map((kind) => ({ kind, collapsed: false })), groups: [], placements: [],
});

const error = (message: string, status: number) => ({ error: message, status });
function shift<T>(items: T[], index: number, dir: "up" | "down") {
  const next = index + (dir === "up" ? -1 : 1);
  if (next >= 0 && next < items.length) [items[index], items[next]] = [items[next]!, items[index]!];
}

export function createSidebar(db: Database, channels: Channels, hub: EventHub) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sidebar_sections (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sidebar_groups (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('channel','workgroup')), name TEXT NOT NULL,
      collapsed INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sidebar_groups_user ON sidebar_groups(user_id,kind,position);
    CREATE TABLE IF NOT EXISTS sidebar_placements (
      user_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      group_id TEXT REFERENCES sidebar_groups(id) ON DELETE SET NULL, position INTEGER NOT NULL,
      PRIMARY KEY (user_id,channel_id),
      FOREIGN KEY (channel_id,user_id) REFERENCES channel_members(channel_id,user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS sidebar_placements_group ON sidebar_placements(group_id);
  `);
  const list = (userId: string): SidebarState => {
    const saved = db.query<{ state: string }, [string]>("SELECT state FROM sidebar_sections WHERE user_id=?").get(userId);
    return {
      sections: saved ? JSON.parse(saved.state) : emptySidebar().sections,
      groups: db.query<Omit<SidebarGroup, "collapsed"> & { collapsed: number }, [string]>(
        "SELECT id,kind,name,collapsed FROM sidebar_groups WHERE user_id=? ORDER BY position,id")
        .all(userId).map((g) => ({ ...g, collapsed: !!g.collapsed })),
      placements: db.query<SidebarState["placements"][number], [string]>(`SELECT channel_id AS channelId,group_id AS groupId
        FROM sidebar_placements WHERE user_id=? ORDER BY position,channel_id`).all(userId),
    };
  };
  const changed = (userId: string) => hub.invalidate({ type: "sidebar.changed", actorId: userId, targetUserId: userId });
  const ownedGroup = (userId: string, id: string) => db.query<{kind: SidebarGroup["kind"]}, [string, string]>(
    "SELECT kind FROM sidebar_groups WHERE user_id=? AND id=?").get(userId, id);

  const createGroup = db.transaction((userId: string, input: z.infer<typeof groupCreate>) => {
    const id = crypto.randomUUID();
    const siblings = list(userId).groups.filter((g) => g.kind === input.kind);
    if (siblings.length >= 100) return error("Section already has 100 groups", 422);
    db.query(`INSERT INTO sidebar_groups (id,user_id,kind,name,position) SELECT ?,?,?,?,COALESCE(MAX(position),-1)+1
      FROM sidebar_groups WHERE user_id=? AND kind=?`).run(id, userId, input.kind, input.name, userId, input.kind);
    changed(userId);
    return { groupId: id };
  }).immediate;
  const updateGroup = db.transaction((userId: string, input: z.infer<typeof groupUpdate>) => {
    const group = ownedGroup(userId, input.groupId);
    if (!group) return error("Group not found", 404);
    db.query(`UPDATE sidebar_groups SET name=COALESCE(?,name),collapsed=COALESCE(?,collapsed) WHERE user_id=? AND id=?`)
      .run(input.name ?? null, input.collapsed === undefined ? null : +input.collapsed, userId, input.groupId);
    if (input.direction) {
      const peers = list(userId).groups.filter((g) => g.kind === group.kind);
      shift(peers, peers.findIndex((g) => g.id === input.groupId), input.direction);
      const update = db.query("UPDATE sidebar_groups SET position=? WHERE user_id=? AND id=?");
      peers.forEach((g, i) => update.run(i, userId, g.id));
    }
    changed(userId);
    return { ok: true };
  }).immediate;
  const updateSection = db.transaction((userId: string, input: z.infer<typeof sectionUpdate>) => {
    const { sections } = list(userId);
    const index = sections.findIndex((s) => s.kind === input.kind);
    if (input.collapsed !== undefined) sections[index]!.collapsed = input.collapsed;
    if (input.direction) shift(sections, index, input.direction);
    db.query(`INSERT INTO sidebar_sections VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state`)
      .run(userId, JSON.stringify(sections));
    changed(userId);
    return { ok: true };
  }).immediate;
  const move = db.transaction((userId: string, input: z.infer<typeof channelMove>) => {
    const channel = channels.channelExists(input.channelId);
    if (!channel || !channels.isMember(input.channelId, userId)) return error("Conversation not found", 404);
    if (input.groupId !== null) {
      const group = ownedGroup(userId, input.groupId);
      if (!group) return error("Group not found", 404);
      if (group.kind !== channel.kind) return error("Conversation and group kinds must match", 422);
    }
    const { placements } = list(userId);
    const byId = new Map(placements.map((p, i) => [p.channelId, { ...p, i }]));
    const peers = channels.listChannels(userId).filter((c) => c.kind === channel.kind && c.id !== input.channelId &&
      (byId.get(c.id)?.groupId ?? null) === input.groupId)
      .sort((a, b) => (byId.get(a.id)?.i ?? Infinity) - (byId.get(b.id)?.i ?? Infinity)).map((c) => c.id);
    const index = input.beforeChannelId === undefined ? peers.length : peers.indexOf(input.beforeChannelId);
    if (index < 0) return error("Anchor must be another conversation in the destination", 422);
    peers.splice(index, 0, input.channelId);
    const update = db.query(`INSERT INTO sidebar_placements VALUES (?,?,?,?)
      ON CONFLICT(user_id,channel_id) DO UPDATE SET group_id=excluded.group_id,position=excluded.position`);
    peers.forEach((cid, i) => update.run(userId, cid, input.groupId, i));
    changed(userId);
    return { ok: true };
  }).immediate;
  const deleteGroup = db.transaction((userId: string, groupId: string) => {
    if (!db.query("DELETE FROM sidebar_groups WHERE user_id=? AND id=?").run(userId, groupId).changes)
      return error("Group not found", 404);
    changed(userId);
    return { ok: true };
  }).immediate;
  return { list, createGroup, updateGroup, updateSection, move, deleteGroup, ownedGroup };
}
export type Sidebar = ReturnType<typeof createSidebar>;
