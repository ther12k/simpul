/** Manual smoke against a running server: bun run smoke [baseUrl]
 * Asserts status + expected payload; exits nonzero on any failure.
 * SMOKE-OK is printed only after every assertion passed. */
const base = (process.argv[2] ?? "http://127.0.0.1:3000/").replace(/\/?$/, "/");

function assert(cond: unknown, label: string, detail?: unknown): asserts cond {
  if (!cond) {
    throw new Error(`smoke assertion failed: ${label}${detail === undefined ? "" : ` (${JSON.stringify(detail)})`}`);
  }
}

try {
  const healthRes = await fetch(`${base}health`);
  assert(healthRes.status === 200, "GET /health status 200", healthRes.status);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert(health.ok === true, "health.ok === true", health);
  assert(health.app === "simpul", "health.app === simpul", health);
  assert(health.journalMode === "wal", "health.journalMode === wal", health);
  console.log("health", health);

  const fd = new FormData();
  fd.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
  const uploadRes = await fetch(`${base}api/upload`, { method: "POST", body: fd });
  assert(uploadRes.status === 201, "POST /api/upload status 201", uploadRes.status);
  const upload = (await uploadRes.json()) as Record<string, unknown>;
  assert(upload.name === "hello.txt", "upload.name === hello.txt", upload);
  assert(upload.size === 5, "upload.size === 5", upload);
  assert(
    upload.sha256 === "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    "upload.sha256 matches sha256(hello)",
    upload,
  );
  console.log("upload", upload);

  console.log("SMOKE-OK");
} catch (err) {
  console.error("SMOKE-FAIL", err instanceof Error ? err.message : err);
  process.exit(1);
}

export {};
