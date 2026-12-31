import { useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Ellipsis, Folder, Hash, LayoutGrid, Plus, UserRound } from "lucide-react";
import type { Channel } from "../channels";
import type { SidebarKind, SidebarState } from "../sidebar";

const labels: Record<SidebarKind, string> = { channel: "Channels", workgroup: "Workgroups (WAG)", dm: "Direct messages" };
const singular = { channel: "channel", workgroup: "workgroup" } as const;
type Person = { id: string; name: string; role: string };
type Props = {
  state: SidebarState; channels: Pick<Channel, "id" | "kind" | "name" | "unread">[];
  activeId: string | null; people: Person[]; open: (id: string) => void; openDm: (user: Person) => Promise<void>;
  post: (path: string, data: unknown) => Promise<unknown>; remove: (id: string) => Promise<unknown>;
  create: (kind: "channel" | "workgroup", name: string) => Promise<unknown>;
};

export function ConversationSidebar({ state, channels, activeId, people, open, openDm, post, create, remove }: Props) {
  const [menu, setMenu] = useState("");
  const [mode, setMode] = useState<"conversation" | "category" | "rename" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start = (next: typeof mode, value = "") => { setMode(next); setName(value); };
  const toggleMenu = (key: string) => { setMenu((current) => current === key ? "" : key); start(null); };
  const run = async (fn: () => Promise<unknown>, close = false) => {
    if (busy) return;
    setError(""); setBusy(true);
    try { await fn(); if (close) { setMenu(""); start(null); } }
    catch (e) { if (!(e instanceof DOMException && e.name === "AbortError")) setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const placements = new Map(state.placements.map((p, index) => [p.channelId, { groupId: p.groupId, index }]));
  const badge = (count: number) => count > 0 && <span className="badge" aria-label={`${count} unread`}>{count}</span>;
  const order = (label: string, index: number, length: number, move: (d: "up" | "down") => Promise<unknown>) =>
    <div className="sidebar-actions">
      {(["up", "down"] as const).map((d) => {
        const Icon = d === "up" ? ArrowUp : ArrowDown;
        const action = `Move ${label} ${d}`;
        return <button key={d} className="icon" title={action} aria-label={action}
          disabled={busy || (d === "up" ? index === 0 : index === length - 1)} onClick={() => void run(() => move(d))}><Icon size={14} /></button>;
      })}
    </div>;
  const options = (key: string, label: string) => <button className="icon sidebar-options" title={`Options for ${label}`}
    aria-label={`Options for ${label}`} aria-expanded={menu === key} onClick={() => toggleMenu(key)}><Ellipsis size={16} /></button>;
  const form = (label: string, submit: string, action: (value: string) => Promise<unknown>) =>
    <form className="sidebar-form" onSubmit={(e: FormEvent) => {
      e.preventDefault();
      if (name.trim()) void run(() => action(name.trim()), true);
    }}>
      <label>{label}<input autoFocus value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} /></label>
      <button className="primary" disabled={busy}>{submit}</button>
    </form>;

  return <>
    {error && <p className="sidebar-error" role="alert">{error}</p>}
    {state.sections.map((section, sectionIndex) => {
      const { kind } = section;
      const label = labels[kind];
      const sectionKey = `section:${kind}`;
      const groups = state.groups.filter((g) => g.kind === kind);
      const visible = channels.filter((c) => c.kind === kind)
        .sort((a, b) => (placements.get(a.id)?.index ?? Infinity) - (placements.get(b.id)?.index ?? Infinity));
      const readCount = (items: typeof visible) => items.reduce((sum, c) => sum + c.unread, 0);
      const changeSection = (patch: object) => post("/api/sidebar/section", { kind, ...patch });
      const moveChannel = (channelId: string, groupId: string | null, beforeChannelId?: string) =>
        post("/api/sidebar/move", { channelId, groupId, beforeChannelId });
      const Collapse = section.collapsed ? ChevronRight : ChevronDown;
      const ChannelIcon = kind === "dm" ? UserRound : kind === "workgroup" ? LayoutGrid : Hash;
      const rows = (groupId: string | null) => {
        const items = visible.filter((c) => (placements.get(c.id)?.groupId ?? null) === groupId);
        return items.map((c, i) => {
          const name = c.name ?? "Direct message";
          const channelKey = `conversation:${c.id}`;
          return <div key={c.id}>
            <div className="sidebar-row">
              <button className={`chan ${c.id === activeId ? "active" : ""}`} aria-current={c.id === activeId ? "true" : undefined} onClick={() => open(c.id)}>
                <span className="channel-label"><ChannelIcon size={15} aria-hidden="true" />{name}</span>{badge(c.unread)}
              </button>
              {options(channelKey, name)}
            </div>
            {menu === channelKey && <div className="sidebar-tools">
              {kind !== "dm" && groups.length > 0 && <label>Category for {name}
                <select value={groupId ?? ""} disabled={busy} onChange={(e) => void run(() => moveChannel(c.id, e.target.value || null), true)}>
                  <option value="">Uncategorized</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select></label>}
              {order(name, i, items.length, (d) => moveChannel(c.id, groupId, items[i + (d === "up" ? -1 : 2)]?.id))}
            </div>}
          </div>;
        });
      };
      return <section className="sidebar-section" aria-label={label} key={kind}>
        <div className="sidebar-row sidebar-section-head">
          <button className="chan sidebar-heading" aria-expanded={!section.collapsed}
            onClick={() => void run(() => changeSection({ collapsed: !section.collapsed }))}>
            <span className="channel-label"><Collapse size={14} aria-hidden="true" />{label}</span>{badge(readCount(visible))}
          </button>
          {options(sectionKey, label)}
        </div>
        {menu === sectionKey && <div className="sidebar-tools">
          {kind !== "dm" && <div className="sidebar-actions">
            <button onClick={() => start("conversation")}><Plus size={14} /> New {singular[kind]}</button>
            <button onClick={() => start("category")}><Plus size={14} /> New category</button>
          </div>}
          {order(label, sectionIndex, state.sections.length, (direction) => changeSection({ direction }))}
          {kind !== "dm" && mode === "conversation" && form(`${kind === "channel" ? "Channel" : "Workgroup"} name`, `Create ${singular[kind]}`, (value) => create(kind, value))}
          {kind !== "dm" && mode === "category" && form("Category name", "Create category", (value) => post("/api/sidebar/groups", { kind, name: value }))}
        </div>}
        {!section.collapsed && <>
          {groups.map((g, i) => {
            const key = `group:${g.id}`;
            const update = (patch: object) => post("/api/sidebar/groups/update", { groupId: g.id, ...patch });
            const Chevron = g.collapsed ? ChevronRight : ChevronDown;
            return <div className="sidebar-category" key={g.id} role="group" aria-label={g.name}>
              <div className="sidebar-row">
                <button className="chan sidebar-category-name" aria-expanded={!g.collapsed} onClick={() => void run(() => update({ collapsed: !g.collapsed }))}>
                  <span className="channel-label"><Chevron size={13} /><Folder size={13} />{g.name}</span>
                  {badge(readCount(visible.filter((c) => placements.get(c.id)?.groupId === g.id)))}
                </button>{options(key, g.name)}
              </div>
              {menu === key && <div className="sidebar-tools">
                <div className="sidebar-actions">
                  <button onClick={() => start("rename", g.name)}>Rename</button>
                  <button onClick={() => start("delete")}>Delete category</button>
                </div>
                {order(g.name, i, groups.length, (direction) => update({ direction }))}
                {mode === "rename" && form("Category name", "Save name", (value) => update({ name: value }))}
                {mode === "delete" && <div className="sidebar-actions">
                  <button disabled={busy} onClick={() => void run(() => remove(g.id), true)}>Confirm delete</button>
                  <button onClick={() => start(null)}>Cancel</button>
                </div>}
              </div>}
              {!g.collapsed && rows(g.id)}
            </div>;
          })}
          {rows(null)}
          {kind === "dm" && <details><summary className="chan">New direct message</summary>
            {people.map((u) => <button key={u.id} className="chan" disabled={busy} onClick={() => void run(() => openDm(u))}>
              <span className="channel-label"><UserRound size={15} />{u.name}</span>
            </button>)}
          </details>}
        </>}
      </section>;
    })}
  </>;
}
