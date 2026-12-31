/** Manual smoke against a running server: bun run smoke [baseUrl] */
const base = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/?$/, "/");
const assert = (condition: unknown, label: string) => {
  if (!condition) throw new Error(`Smoke assertion failed: ${label}`);
};
try {
  const response = await fetch(`${base}health`, { redirect: "error" });
  assert(response.status === 200, "GET /health returns 200");
  const health = await response.json() as Record<string, unknown>;
  assert(health.ok === true && health.app === "simpul" && health.journalMode === "wal", "health payload");
  const origin = process.env.SIMPUL_ORIGIN ?? "http://localhost:3000";
  const upload = (cookie?: string) => {
    const body = new FormData();
    body.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    return fetch(`${base}api/upload`, { method: "POST", body, redirect: "error",
      headers: cookie ? { origin, cookie } : { origin } });
  };
  assert((await upload()).status === 401, "anonymous upload is rejected");
  if (process.env.SIMPUL_SMOKE_COOKIE) {
    const res = await upload(process.env.SIMPUL_SMOKE_COOKIE);
    assert(res.status === 201, "authenticated upload returns 201");
    const file = await res.json() as Record<string, unknown>;
    assert(file.name === "hello.txt" && file.size === 5 &&
      file.sha256 === "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    "authenticated upload payload");
  }
  console.log("SMOKE-OK");
} catch (error) {
  console.error("SMOKE-FAIL", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

export {};
