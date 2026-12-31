import { useEffect, useState } from "react";

type Channel = { id: string; name: string | null; kind: string };
type Bot = { id: string; name: string; killed: boolean };
type Model = { kind: "luna" | "byok"; baseUrl: string | null; model: string | null };
type Companion = { id: string; name: string; channelIds: string[]; scopes: string[]; revokedAt: number | null; mcpEnabled: boolean };
type Audit = { id: number; action: string; target: string | null; at: number };
const grants = {
  "chat.write": "Allow posting",
  "structure.write": "Manage channels, workgroups and members",
  "sidebar.write": "Organize my sidebar",
  "task.read": "Read linked tasks",
  "task.write": "Manage tasks",
  "doc.read": "Read documents",
  "doc.write": "Upload and manage documents",
  "space.read": "Read Spaces",
  "space.write": "Build and present Spaces",
  "destructive.request": "Request destructive approvals",
  "suggest.write": "Suggest channels or tasks via companion HTTP",
} as const;
type Grant = keyof typeof grants;
type Props = {
  admin: boolean; channels: Channel[];
  get: (path: string) => Promise<any>;
  post: (path: string, body: unknown) => Promise<any>;
};

export function AgentControls({ admin, channels, get, post }: Props) {
  const [bot, setBot] = useState<Bot | null>(null);
  const [kills, setKills] = useState({ personalKilled: false, globalKilled: false });
  const [config, setConfig] = useState<Model | null>(null);
  const [companions, setCompanions] = useState<Companion[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [testId, setTestId] = useState("");
  const [name, setName] = useState("");
  const [scopeChannels, setScopeChannels] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<Grant[]>(["chat.write"]);
  const [credential, setCredential] = useState<{ id: string; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = async () => {
    const [state, settings, log] = await Promise.all([get("/api/bot"), get("/api/bot/config"), get("/api/bot/audit")]);
    setBot(state.bot);
    setKills(state);
    setConfig(settings.config);
    setCompanions(settings.companions);
    setAudit(log.audit);
  };
  const act = async (action: () => Promise<unknown>, reload = true) => {
    setError(""); setBusy(true);
    try { await action(); if (reload) await refresh(); }
    catch (e) { if (!(e instanceof DOMException && e.name === "AbortError")) setError((e as Error).message); }
    finally { setBusy(false); }
  };
  useEffect(() => { void act(refresh, false); }, [get]);
  const byok = { baseUrl: baseUrl.trim(), model: model.trim(), apiKey };

  return <>
    {error && <p role="alert">{error}</p>}
    <section className="settings-band">
      <h3>Personal bot</h3>
      <p>{bot ? `${bot.name} · ${bot.killed ? "Stopped" : "Available"}` : "Loading bot…"}</p>
      <label><input type="checkbox" checked={kills.personalKilled} disabled={!bot || busy}
        onChange={(e) => void act(() => post("/api/bot/kill", { on: e.target.checked, scope: "mine" }))} /> Stop my bot</label>
      {admin && <label><input type="checkbox" checked={kills.globalKilled} disabled={!bot || busy}
        onChange={(e) => void act(() => post("/api/bot/kill", { on: e.target.checked, scope: "global" }))} /> Stop all bots</label>}
    </section>
    <section className="settings-band">
      <h3>Model</h3>
      <p>{config?.kind === "byok" ? `BYOK · ${config.model}` : config ? "Luna" : "Loading model…"}</p>
      {config?.kind === "byok" && <button disabled={busy} onClick={() => void act(async () => {
        await post("/api/bot/config/luna", {}); setApiKey(""); setTestId("");
      })}>Use Luna</button>}
      <form className="fields" onSubmit={(e) => {
        e.preventDefault();
        void act(async () => { setTestId((await post("/api/bot/config/test", byok)).testId); }, false);
      }}>
        <label>BYOK endpoint<input type="url" value={baseUrl} required disabled={busy}
          onChange={(e) => { setBaseUrl(e.target.value); setTestId(""); }} /></label>
        <label>Model ID<input value={model} required disabled={busy}
          onChange={(e) => { setModel(e.target.value); setTestId(""); }} /></label>
        <label>API key<input type="password" autoComplete="off" value={apiKey} required disabled={busy}
          onChange={(e) => { setApiKey(e.target.value); setTestId(""); }} /></label>
        <div className="actions">
          <button disabled={busy} type="submit">Test connection</button>
          <button className="primary" type="button" disabled={busy || !testId} onClick={() => void act(async () => {
            await post("/api/bot/config/byok", { ...byok, testId });
            setApiKey(""); setTestId("");
          })}>Save BYOK</button>
          {testId && <span role="status">Connection verified</span>}
        </div>
      </form>
    </section>
    <section className="settings-band">
      <h3>Companions</h3>
      {companions.map((c) => <div className="task" key={c.id}>
        <span>{c.name} · {c.revokedAt !== null ? "Revoked" : c.scopes.some((s) => s !== "read" && s !== "chat.write")
          ? c.scopes.join(", ") : c.scopes.includes("chat.write") ? "Read + post" : "Read only"}
          {c.revokedAt === null && !c.mcpEnabled && " · Legacy HTTP only"}</span>
        {c.revokedAt === null && <button disabled={busy} onClick={() => void act(async () => {
          await post(`/api/bot/companions/${c.id}/revoke`, {});
          if (credential?.id === c.id) setCredential(null);
        })}>Revoke</button>}
      </div>)}
      <form className="fields" onSubmit={(e) => {
        e.preventDefault();
        void act(async () => {
          const result = await post("/api/bot/companions", { name, channelIds: scopeChannels,
            scopes: ["read", ...permissions] });
          setCredential({ id: result.companion.id, token: result.token });
          setName(""); setScopeChannels([]); setPermissions(["chat.write"]);
        });
      }}>
        <label>Companion name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} /></label>
        <fieldset disabled={busy}><legend>Allowed channels</legend>
          {channels.filter((c) => c.kind !== "dm").map((c) => <label key={c.id}>
            <input type="checkbox" checked={scopeChannels.includes(c.id)}
              onChange={(e) => setScopeChannels((ids) => e.target.checked ? [...ids, c.id] : ids.filter(id => id !== c.id))} /> {c.name}
          </label>)}
        </fieldset>
        <fieldset disabled={busy}><legend>Companion grants</legend>
          {(Object.entries(grants) as [Grant, string][]).map(([scope, label]) => <label key={scope}>
            <input type="checkbox" checked={permissions.includes(scope)} onChange={(e) => {
              const checked = e.target.checked;
              setPermissions((current) => checked ? [...current, scope] : current.filter((s) => s !== scope));
            }} /> {label}
          </label>)}
        </fieldset>
        <button className="primary" disabled={busy || (!scopeChannels.length &&
          !permissions.includes("structure.write") && !permissions.includes("sidebar.write"))}>Attach companion</button>
      </form>
      {credential && <div className="fields">
        <label>MCP endpoint<input readOnly value={new URL("/mcp", location.origin).href} onFocus={(e) => e.target.select()} /></label>
        <label>Companion token (shown once)<input readOnly value={credential.token} onFocus={(e) => e.target.select()} /></label>
        <button onClick={() => setCredential(null)}>Dismiss token</button>
      </div>}
    </section>
    <section className="settings-band">
      <div className="actions"><h3>Audit log</h3><button disabled={busy} onClick={() => void act(refresh, false)}>Refresh</button></div>
      {!audit.length && <p>No recorded actions.</p>}
      {audit.map((entry) => <div className="task" key={entry.id}>
        <time>{new Date(entry.at).toLocaleString()}</time><span>{entry.action}</span>{entry.target && <span className="meta">{entry.target}</span>}
      </div>)}
    </section>
  </>;
}
