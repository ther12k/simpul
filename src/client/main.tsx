import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createSimpulTree } from "./api";

function App() {
  const [status, setStatus] = useState("checking…");
  useEffect(() => {
    const api = createSimpulTree(location.origin);
    api.health.get().then((r) => setStatus(r.ok ? `ok · lugas ${r.data.lugas.slice(0, 8)} · db ${r.data.journalMode}` : `error ${r.status}`));
  }, []);
  return (
    <main style={{ fontFamily: "system-ui", background: "#111", color: "#eee", minHeight: "100vh", padding: 24 }}>
      <h1>Simpul</h1>
      <p>Team chat + workgroups + personal AI bot.</p>
      <p>Slice 0a bootstrap · {status}</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
