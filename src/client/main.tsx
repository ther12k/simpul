import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createSimpulTree } from "./api";

const b64urlToBytes = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const bytesToB64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function post(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST", credentials: "include",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) throw new Error(data.title ?? `HTTP ${res.status}`);
  return data;
}

function App() {
  const [status, setStatus] = useState("checking…");
  const [user, setUser] = useState<any>(null);
  const [bootstrap, setBootstrap] = useState(false);
  const [name, setName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState("");

  const refresh = async () => {
    const s = await (await fetch("/api/auth/status", { credentials: "include" })).json() as any;
    setUser(s.user); setBootstrap(s.bootstrap);
  };
  useEffect(() => {
    const api = createSimpulTree(location.origin);
    api.health.get().then((r) => setStatus(r.ok ? `ok · lugas ${r.data.lugas.slice(0, 8)} · db ${r.data.journalMode}` : `error ${r.status}`));
    refresh().catch(() => {});
  }, []);

  const register = async () => {
    setError("");
    try {
      const { options, challenge, userId } = await post("/api/auth/register/options", { name, inviteCode: inviteCode || undefined });
      options.challenge = b64urlToBytes(options.challenge);
      options.user.id = b64urlToBytes(options.user.id);
      options.excludeCredentials = (options.excludeCredentials ?? []).map((c: any) => ({ ...c, id: b64urlToBytes(c.id) }));
      const cred = await (navigator as any).credentials.create({ publicKey: options });
      const resp = cred.response;
      await post("/api/auth/register/verify", {
        userId, challenge,
        response: {
          id: cred.id,
          response: {
            clientDataJSON: bytesToB64url(resp.clientDataJSON),
            attestationObject: bytesToB64url(resp.attestationObject),
            transports: resp.getTransports?.() ?? [],
          },
        },
      });
      await refresh();
    } catch (e: any) { setError(e.message ?? String(e)); }
  };

  const login = async () => {
    setError("");
    try {
      const { options, challenge } = await post("/api/auth/login/options", {});
      options.challenge = b64urlToBytes(options.challenge);
      options.allowCredentials = (options.allowCredentials ?? []).map((c: any) => ({ ...c, id: b64urlToBytes(c.id) }));
      const cred = await (navigator as any).credentials.get({ publicKey: options });
      const resp = cred.response;
      await post("/api/auth/login/verify", {
        challenge,
        response: {
          id: cred.id,
          response: {
            clientDataJSON: bytesToB64url(resp.clientDataJSON),
            authenticatorData: bytesToB64url(resp.authenticatorData),
            signature: bytesToB64url(resp.signature),
            userHandle: resp.userHandle ? bytesToB64url(resp.userHandle) : null,
          },
        },
      });
      await refresh();
    } catch (e: any) { setError(e.message ?? String(e)); }
  };

  const logout = async () => { await post("/api/auth/logout", {}).catch(() => {}); await refresh(); };

  return (
    <main style={{ fontFamily: "system-ui", background: "#111", color: "#eee", minHeight: "100vh", padding: 24 }}>
      <h1>Simpul</h1>
      <p>Team chat + workgroups + personal AI bot.</p>
      <p>Slice 0b passkey auth · {status}</p>
      {user ? (
        <div>
          <p>Logged in as <b>{user.name}</b> ({user.role})</p>
          <button onClick={register}>Add another passkey</button>{" "}
          <button onClick={logout}>Logout</button>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 8, maxWidth: 320 }}>
          <p>{bootstrap ? "First user becomes admin. Register your passkey:" : "Login with passkey, or register with invite code:"}</p>
          <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
          {!bootstrap && <input placeholder="Invite code (register only)" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} />}
          <button onClick={register}>Register passkey</button>
          <button onClick={login}>Login with passkey</button>
        </div>
      )}
      {error && <p style={{ color: "#f88" }}>{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
