import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createApp, LUGAS_PIN } = await import("../src/app");
const { openDb } = await import("../src/db");
const { createSimpulTree } = await import("../src/client/api");
const { registerPasskey, authHeaders } = await import("./helpers/authenticator");

const app = createApp(openDb(join(mkdtempSync(join(tmpdir(), "simpul-")), "test.db")));
let server: ReturnType<typeof app.serve>;
let base: string;
let cookie = "";
beforeAll(async () => {
  server = app.serve({ port: 0 }); base = String(server.url);
  cookie = (await registerPasskey(base, "Smoke")).cookie;
});
afterAll(() => server.stop(true));

describe("slice 0a smoke", () => {
  test("health route + WAL", async () => {
    const res = await fetch(`${base}health`);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    expect(body.lugas).toBe(LUGAS_PIN);
    expect(body.journalMode).toBe("wal");
  });

  test("typed client routeTree echo", async () => {
    const api = createSimpulTree(base, { ...authHeaders, cookie });
    const got = await api.api.echo({ id: "42" }).get();
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.data.id).toBe("42");
    const posted = await api.api.echo.post({ body: { text: "halo" } });
    expect(posted.ok).toBe(true);
    if (posted.ok) expect(posted.data.text).toBe("halo");
  });

  test("SSE echo + replay cursor", async () => {
    const res = await fetch(`${base}api/events?msg=halo`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    expect(text).toContain("halo");
    await reader.cancel();
    const replay = await fetch(`${base}api/events?msg=halo`, { headers: { "last-event-id": "1", cookie } });
    const r2 = replay.body!.getReader();
    const chunk = new TextDecoder().decode((await r2.read()).value);
    expect(chunk).not.toContain("halo");
    expect(chunk).toContain("ready");
    await r2.cancel();
  });

  test("upload echo with sha256", async () => {
    const fd = new FormData();
    fd.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    const res = await fetch(`${base}api/upload`, { method: "POST", body: fd, headers: { origin: authHeaders.origin, cookie } });
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.name).toBe("hello.txt");
    expect(body.size).toBe(5);
    expect(body.sha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });

  test("index serves React shell", async () => {
    const res = await fetch(base);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Simpul");
  });
});
