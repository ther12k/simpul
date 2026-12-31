import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { History, Pencil, Plus, Presentation, Share2, X } from "lucide-react";
import type { Space, SpaceContent } from "../space-templates";

export type SpaceRef = { channelId: string; id: string; version?: number };
export type SpaceSummary = Omit<Space, "data">;
export type SpaceDraft = { target: SpaceRef | null; content: SpaceContent };
type HistoryPage = { currentVersion: number; versions: { version: number; updatedAt: number }[]; nextBefore: number | null };
type Props = {
  channelId: string; target: SpaceRef | null; revision: number; select: (target: SpaceRef | null) => void;
  get: (path: string) => Promise<any>; post: (path: string, body: unknown) => Promise<any>;
  drafts?: ReadonlyMap<string | null, SpaceDraft>;
  saving: boolean;
  saveDraft: (draft: SpaceDraft, path: string, body: unknown) => Promise<{ space: Space } | null>;
  changeDraft: (id: string | null, next: SpaceDraft | null, expected?: SpaceDraft) => void;
};

const kinds = { brief: "Brief", checklist: "Checklist", metrics: "Metrics" } as const;
const blank = (template: SpaceContent["template"], title = ""): SpaceContent => {
  switch (template) {
    case "brief": return { template, title, data: { summary: "", sections: [] } };
    case "checklist": return { template, title, data: { items: [{ label: "", done: false }] } };
    case "metrics": return { template, title, data: { metrics: [{ label: "", value: "", note: "" }] } };
  }
};

function SpaceForm({ draft, update, save, cancel, busy }: {
  draft: SpaceContent; update: (draft: SpaceContent) => void; save: () => void; cancel: () => void; busy: boolean;
}) {
  const rows = <T,>(items: T[], set: (next: T[]) => void, label: string, max: number, min: number,
    make: () => T, render: (item: T, setRow: (row: T) => void, index: number) => React.ReactNode) => <>
    {items.map((row, i) => <fieldset key={i} className="space-fields">
      <legend>{label} {i + 1}</legend>
      {render(row, (next) => set(items.map((v, j) => i === j ? next : v)), i)}
      <button className="icon" type="button" title={`Remove ${label.toLowerCase()} ${i + 1}`} aria-label={`Remove ${label.toLowerCase()} ${i + 1}`}
        disabled={busy || items.length <= min} onClick={() => set(items.filter((_, j) => i !== j))}><X size={15} /></button>
    </fieldset>)}
    <div><button type="button" disabled={busy || items.length >= max} onClick={() => set([...items, make()])}>
      <Plus size={14} /> Add {label.toLowerCase()}</button></div>
  </>;
  return <form className="fields space-editor" onSubmit={(e) => { e.preventDefault(); save(); }}>
    <fieldset className="fields" disabled={busy}>
    <label>Space title<input value={draft.title} maxLength={100} required onChange={(e) => update({ ...draft, title: e.target.value })} /></label>
    <label>Template<select value={draft.template} onChange={(e) => update(blank(e.target.value as SpaceContent["template"], draft.title))}>
      {Object.entries(kinds).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
    </select></label>
    {draft.template === "brief" && <>
      <label>Summary<textarea required maxLength={2000} rows={3} value={draft.data.summary}
        onChange={(e) => update({ ...draft, data: { ...draft.data, summary: e.target.value } })} /></label>
      {rows(draft.data.sections, (sections) => update({ ...draft, data: { ...draft.data, sections } }), "Section", 12, 0,
        () => ({ heading: "", text: "" }), (row, set) => <>
          <label>Heading<input required maxLength={100} value={row.heading} onChange={(e) => set({ ...row, heading: e.target.value })} /></label>
          <label>Text<textarea required maxLength={2000} rows={3} value={row.text} onChange={(e) => set({ ...row, text: e.target.value })} /></label>
        </>)}
    </>}
    {draft.template === "checklist" && rows(draft.data.items, (items) => update({ ...draft, data: { items } }), "Item", 40, 1,
      () => ({ label: "", done: false }), (row, set) => <>
        <label>Item label<input required maxLength={280} value={row.label} onChange={(e) => set({ ...row, label: e.target.value })} /></label>
        <label><input type="checkbox" checked={row.done} onChange={(e) => set({ ...row, done: e.target.checked })} /> Done</label>
      </>)}
    {draft.template === "metrics" && rows(draft.data.metrics, (metrics) => update({ ...draft, data: { metrics } }), "Metric", 12, 1,
      () => ({ label: "", value: "", note: "" }), (row, set) => <>
        <label>Metric label<input required maxLength={100} value={row.label} onChange={(e) => set({ ...row, label: e.target.value })} /></label>
        <label>Value<input required maxLength={80} value={row.value} onChange={(e) => set({ ...row, value: e.target.value })} /></label>
        <label>Note<input maxLength={280} value={row.note ?? ""} onChange={(e) => set({ ...row, note: e.target.value })} /></label>
      </>)}
    <div className="actions"><button className="primary">Save Space</button><button type="button" onClick={cancel}>Discard draft</button></div>
    </fieldset>
  </form>;
}

export function SpacesPanel({ channelId, target, revision, select, get, post, drafts, changeDraft, saving, saveDraft }: Props) {
  const path = `/api/channels/${encodeURIComponent(channelId)}/spaces`;
  const selectedId = target?.channelId === channelId ? target.id : undefined;
  const selectedVersion = selectedId ? target?.version : undefined;
  const selectedPath = selectedId ? `${path}/${encodeURIComponent(selectedId)}` : null;
  const [list, setList] = useState<SpaceSummary[] | null>(null);
  const [loaded, setLoaded] = useState<{ key: string; space: Space; history: HistoryPage } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const [restoreVersion, setRestoreVersion] = useState<number | null>(null);
  const key = `${selectedPath}:${selectedVersion ?? "latest"}`;
  const draftId = selectedId ?? null;
  const savedDraft = drafts?.get(draftId);
  const draft = savedDraft && savedDraft.target?.version === selectedVersion ? savedDraft : null;
  const current = loaded?.key === key ? loaded : null;
  const selected = current?.space;
  const history = current?.history;
  const viewTop = useRef<HTMLHeadingElement>(null);
  const navigation = useRef<object | null>(null);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    navigation.current = {};
    return () => { navigation.current = null; };
  }, [key]);

  useEffect(() => {
    let live = true;
    get(path).then((r) => { if (live) setList(r.spaces); }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [get, path, revision, reload]);
  useEffect(() => {
    if (!selectedPath) return;
    let live = true;
    const query = selectedVersion ? `?version=${selectedVersion}` : "";
    Promise.all([get(`${selectedPath}${query}`), get(`${selectedPath}/versions`)]).then(([r, history]) => {
      if (live) setLoaded({ key, space: r.space, history });
    }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [get, key, selectedPath, selectedVersion, revision, reload]);
  useEffect(() => { if (selected) viewTop.current?.focus({ preventScroll: true }); }, [selected?.id, selected?.version]);

  const run = async (op: () => Promise<void>) => {
    if (inFlight.current) return;
    const location = navigation.current;
    inFlight.current = true;
    setError(""); setNotice(""); setBusy(true);
    try { await op(); }
    catch (e) { if (location === navigation.current && !(e instanceof DOMException && e.name === "AbortError")) setError((e as Error).message); }
    finally { inFlight.current = false; if (navigation.current) setBusy(false); }
  };
  const open = (ref: SpaceRef | null) => {
    setRestoreVersion(null); setError(""); setNotice("");
    select(ref);
  };
  const save = () => void run(async () => {
    if (!draft) return;
    const location = navigation.current;
    const result = draft.target === null ? await saveDraft(draft, path, draft.content) :
      await saveDraft(draft, `${path}/${encodeURIComponent(draft.target.id)}`,
        { content: draft.content, expectedVersion: draft.target.version });
    if (!result) return;
    changeDraft(draftId, null, draft);
    if (navigation.current === location) { open(result.space); setReload((i) => i + 1); }
  });

  return <div className="panel settings-band spaces-panel">
    <div className="actions space-heading"><h3>Spaces</h3>
      {(!draft || draft.target) && <button className="primary" disabled={busy} onClick={() => {
        if (!drafts?.has(null)) changeDraft(null, { target: null, content: blank("brief") });
        open(null);
      }}><Plus size={15} /> {drafts?.has(null) ? "Resume new Space" : "New Space"}</button>}</div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {draft ? <SpaceForm draft={draft.content} update={(content) => changeDraft(draftId, { ...draft, content }, draft)}
      busy={busy || saving} save={save} cancel={() => changeDraft(draftId, null, draft)} /> :
      selected && selectedPath && history ? <section className="space-viewer">
        <header className="actions">
          <div><h4 tabIndex={-1} ref={viewTop}>{selected.title}</h4><span className="meta">{kinds[selected.template]} · v{selected.version}</span></div>
          <button className="icon" aria-label="Close Space" title="Close Space" onClick={() => open(null)}><X size={16} /></button>
        </header>
        <iframe title={`Space preview: ${selected.title}`} sandbox="" src={`${selectedPath}/html?version=${selected.version}`} />
        <div className="actions">
          {savedDraft ? <button disabled={busy} onClick={() => open(savedDraft.target)}>
            <Pencil size={14} /> Resume draft</button> :
            <button disabled={busy || selected.version !== history.currentVersion} onClick={() => {
              const ref = { id: selected.id, channelId, version: selected.version };
              const { id, channelId: _, version, updatedAt, ...content } = selected;
              changeDraft(id, { target: ref, content });
              open(ref);
            }}><Pencil size={14} /> Edit</button>}
          <button disabled={busy} onClick={() => void run(async () => {
            await post(`${selectedPath}/share`, { version: selected.version }); setNotice("Shared in chat.");
          })}><Share2 size={14} /> Share</button>
          <button disabled={busy} onClick={() => void run(async () => {
            await post(`${selectedPath}/present`, { version: selected.version, scope: "channel" }); setNotice("Presentation announced.");
          })}><Presentation size={15} /> Present</button>
          <button aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}><History size={15} /> Versions</button>
        </div>
        {showHistory && <section aria-label="Space versions">
          {history.versions.map(({ version, updatedAt }) => <div key={version} className="task">
            <span>v{version}{version === history.currentVersion ? " · Current" : ""} <time className="meta">{new Date(updatedAt).toLocaleString()}</time></span>
            <div className="actions">
              <button disabled={version === selected.version || busy} onClick={() => open({ id: selected.id, channelId, version })}>View v{version}</button>
              {version !== history.currentVersion && <button disabled={busy} onClick={() => setRestoreVersion(version)}>Restore v{version}</button>}
            </div>
          </div>)}
          {restoreVersion !== null && <div className="actions">
            <button className="primary" disabled={busy} onClick={() => void run(async () => {
              const location = navigation.current;
              const { space } = await post(`${selectedPath}/rollback`, { expectedVersion: history.currentVersion, version: restoreVersion });
              if (navigation.current === location) { open(space); setReload((v) => v + 1); }
            })}>Confirm restore v{restoreVersion}</button>
            <button onClick={() => setRestoreVersion(null)}>Cancel</button>
          </div>}
          {history.nextBefore !== null && <button disabled={busy} onClick={() => void run(async () => {
            const page: HistoryPage = await get(`${selectedPath}/versions?before=${history.nextBefore}`);
            setLoaded((cur) => cur?.key === key ? { ...cur, history: { ...page, versions: [...history.versions, ...page.versions] } } : cur);
          })}>Older versions</button>}
        </section>}
      </section> : selectedPath && !error ? <p role="status">Loading Space...</p> : null}
    {list?.length === 0 && !draft && <p>No Spaces yet.</p>}
    {list === null && !error && <p role="status">Loading Spaces...</p>}
    {!draft && list?.map((space) => <div className="task" key={space.id}>
      <span>{space.title} <span className="meta">{kinds[space.template]} · v{space.version}</span></span>
      <div className="actions">
        {drafts?.has(space.id) && <button disabled={busy} onClick={() => open(drafts.get(space.id)!.target)}
          aria-label={`Resume draft for ${space.title}`}>Resume draft</button>}
        <button disabled={busy} onClick={() => open(space)} aria-label={`Open Space ${space.title}`}>Open</button>
      </div>
    </div>)}
  </div>;
}
