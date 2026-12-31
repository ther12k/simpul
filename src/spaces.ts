import type { Database } from "bun:sqlite";
import type { Authority } from "./authority";
import type { Channels } from "./channels";
import type { EventHub } from "./events";
import { spaceContent, type Space, type SpaceContent } from "./space-templates";

const error = (error: string, status: number) => ({ error, status });
export const spaceLink = (space: Pick<Space, "channelId" | "id" | "version">) =>
  `/?channel=${encodeURIComponent(space.channelId)}&space=${encodeURIComponent(space.id)}&version=${space.version}`;

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => entities[c]!);
export function renderSpace(space: SpaceContent): string {
  let content: string;
  switch (space.template) {
    case "brief":
      content = `<p>${escape(space.data.summary)}</p>` + space.data.sections.map((s) =>
        `<section><h2>${escape(s.heading)}</h2><p>${escape(s.text)}</p></section>`).join("");
      break;
    case "checklist":
      content = `<ul>${space.data.items.map((i) => `<li><span>${i.done ? "Done" : "Open"}</span> ${escape(i.label)}</li>`).join("")}</ul>`;
      break;
    case "metrics":
      content = `<dl>${space.data.metrics.map((m) => `<div><dt>${escape(m.label)}</dt><dd>${escape(m.value)}</dd>${
        m.note ? `<dd class="note">${escape(m.note)}</dd>` : ""}</div>`).join("")}</dl>`;
      break;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(space.title)}</title><style>
:root{color-scheme:light dark;font:16px system-ui}body{max-width:48rem;margin:0 auto;padding:1.5rem;overflow-wrap:anywhere}
h1{font-size:1.75rem;margin:0 0 1rem}h2{font-size:1.15rem;margin-bottom:.25rem}p{white-space:pre-wrap;margin-top:0}
li{margin-bottom:.65rem}li span{font-size:.8rem;font-weight:700;margin-right:.5rem}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:1rem}
dl div{border-top:1px solid GrayText;padding:.8rem 0}dd{margin:0;font-size:1.55rem;font-weight:650}dd.note{font-size:.9rem;font-weight:400}
</style></head><body><h1>${escape(space.title)}</h1>${content}</body></html>`;
}

type Actor = { actorId: string; channelId: string; mcp?: boolean };
type Row = { id: string; channel_id: string; version: number; content: string; created_at: number };

export function createSpaces(db: Database, channels: Channels, authority: Authority, hub: EventHub) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spaces (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      current_version INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS spaces_channel ON spaces(channel_id,id);
    CREATE TABLE IF NOT EXISTS space_versions (
      space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (space_id,version)
    );
  `);
  const SELECT = `SELECT s.id,s.channel_id,v.version,v.content,v.created_at FROM spaces s
    JOIN space_versions v ON s.id=v.space_id`;
  const readRow = (channelId: string, id: string, version?: number) => db.query<Row, [string, string, number | null]>(
    `${SELECT} WHERE s.channel_id=? AND s.id=? AND v.version=COALESCE(?,s.current_version)`).get(channelId, id, version ?? null);
  const unpack = (row: Row): Space => ({ ...spaceContent.parse(JSON.parse(row.content)),
    id: row.id, channelId: row.channel_id, version: row.version, updatedAt: row.created_at });
  const check = (input: Actor, action: string) => {
    const d = (input.mcp ? authority.authorizeMcp : authority.authorize)({ ...input, action });
    return d.allow ? null : error(d.reason, 403);
  };
  const list = (input: Actor) => check(input, "space.list") ?? { spaces: db.query<Row, [string]>(
    `${SELECT} WHERE s.channel_id=? AND v.version=s.current_version ORDER BY v.created_at DESC,s.id`).all(input.channelId)
    .map((r) => { const { data, ...space } = unpack(r); return space; }) };
  const get = (input: Actor, id: string, version?: number) => {
    const denied = check(input, "space.read");
    if (denied) return denied;
    const row = readRow(input.channelId, id, version);
    return row ? { space: unpack(row) } : error("Space version not found", 404);
  };
  const versions = (input: Actor, id: string, before?: number) => {
    const found = get(input, id);
    if ("error" in found) return found;
    const rows = db.query<{ version: number; updatedAt: number }, [string, number]>(
      `SELECT version,created_at AS updatedAt FROM space_versions WHERE space_id=? AND version<?
       ORDER BY version DESC LIMIT 51`).all(id, before ?? Number.MAX_SAFE_INTEGER);
    const page = rows.slice(0, 50);
    return { currentVersion: found.space.version, versions: page, nextBefore: rows.length > 50 ? page.at(-1)!.version : null };
  };
  const write = (input: Actor, id: string, version: number, content: SpaceContent, action: string) => {
    const updatedAt = Date.now();
    db.query("INSERT INTO space_versions VALUES (?,?,?,?)").run(id, version, JSON.stringify(content), updatedAt);
    authority.audit(input.actorId, authority.principal(input.actorId)?.owner_id ?? null, action, id,
      { channelId: input.channelId, version });
    hub.invalidate({ type: "space.changed", actorId: input.actorId, channelId: input.channelId });
    return { space: { ...content, id, channelId: input.channelId, version, updatedAt } };
  };
  const create = db.transaction((input: Actor, content: SpaceContent) => {
    const denied = check(input, "space.create");
    if (denied) return denied;
    const parsed = spaceContent.safeParse(content);
    if (!parsed.success) return error("Invalid template data", 422);
    const id = crypto.randomUUID();
    db.query("INSERT INTO spaces VALUES (?,?,1)").run(id, input.channelId);
    return write(input, id, 1, parsed.data, "space.create");
  }).immediate;
  const revise = db.transaction((input: Actor, id: string, expected: number,
    change: { content: SpaceContent } | { version: number }) => {
    const action = "content" in change ? "space.update" : "space.rollback";
    const denied = check(input, action);
    if (denied) return denied;
    const current = readRow(input.channelId, id);
    if (!current) return error("Space not found", 404);
    if (current.version !== expected) return error("Space changed; reopen the latest version", 409);
    const source = "version" in change ? readRow(input.channelId, id, change.version) : null;
    if ("version" in change && !source) return error("Space version not found", 404);
    const parsed = spaceContent.safeParse("content" in change ? change.content : JSON.parse(source!.content));
    if (!parsed.success) return error("Invalid template data", 422);
    db.query("UPDATE spaces SET current_version=? WHERE id=?").run(expected + 1, id);
    return write(input, id, expected + 1, parsed.data, action);
  }).immediate;
  const share = db.transaction((input: Actor, id: string, version?: number) => {
    const denied = check(input, "space.share");
    if (denied) return denied;
    const found = get(input, id, version);
    if ("error" in found) return found;
    const link = spaceLink(found.space);
    const sent = channels.postMessage({ channelId: input.channelId, authorId: input.actorId, passive: true,
      body: `Space: ${found.space.title.replace(/\s+/g, " ")} (v${found.space.version})\n${link}` });
    if ("error" in sent) return sent;
    authority.audit(input.actorId, authority.principal(input.actorId)?.owner_id ?? null,
      "space.share", id, { channelId: input.channelId, version: found.space.version });
    return { link, messageId: sent.message.id };
  }).immediate;
  const present = db.transaction((input: Actor, id: string, version: number | undefined, scope: "self" | "channel") => {
    if (input.mcp && scope !== "channel") return error("MCP cannot control a viewer", 403);
    const denied = check(input, "space.present");
    if (denied) return denied;
    const found = get(input, id, version);
    if ("error" in found) return found;
    const owner = authority.principal(input.actorId)?.owner_id ?? null;
    const targetUserId = scope === "self" ? (owner ?? input.actorId) : null;
    const { data, ...space } = found.space;
    // Announcements never force-open another user's viewer.
    hub.invalidate({ type: "space.presented", channelId: input.channelId,
      actorId: input.actorId, targetUserId, payload: { scope, space } });
    authority.audit(input.actorId, owner, "space.present", id, { channelId: input.channelId, version: space.version, scope });
    return { space, link: spaceLink(space), scope };
  }).immediate;
  return { list, get, versions, create, revise, share, present };
}
export type Spaces = ReturnType<typeof createSpaces>;
