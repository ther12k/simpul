import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createApp, LUGAS_PIN } = await import("../src/app");
const { openDb } = await import("../src/db");
const { createSimpulTree } = await import("../src/client/api");
const { registerPasskey, authHeaders } = await import("./helpers/authenticator");
const { resolveBindHost } = await import("../src/server");

const app = createApp(openDb(join(mkdtempSync(join(tmpdir(), "simpul-")), "test.db")));
let server: ReturnType<typeof app.serve>;
let base: string;
let cookie = "";
beforeAll(async () => {
  server = app.serve({ hostname: resolveBindHost(), port: 0 }); base = String(server.url);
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

  test("SSE stream ready + cursor (slice 1b durable events)", async () => {
    const res = await fetch(`${base}api/events`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("event: ready")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    expect(text).toContain('"cursor"');
    expect((await fetch(`${base}api/events`)).status).toBe(401);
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

  test("dev listener accepts only numeric loopback", () => {
    expect(resolveBindHost()).toBe("127.0.0.1");
    expect(resolveBindHost("")).toBe("127.0.0.1");
    expect(resolveBindHost("::1")).toBe("::1");
    for (const host of ["localhost", "0.0.0.0", "::", "192.168.0.1"])
      expect(() => resolveBindHost(host)).toThrow(/loopback/);
    expect(new URL(base).hostname).toBe("127.0.0.1");
  });

  test("manual smoke asserts health, anonymous denial and authenticated upload", async () => {
    const run = async (url: string) => {
      const proc = Bun.spawn([process.execPath, "run", "scripts/smoke.ts", url], {
        cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, SIMPUL_ORIGIN: authHeaders.origin, SIMPUL_SMOKE_COOKIE: cookie },
      });
      return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    };
    const [status, out] = await run(base);
    expect(status).toBe(0);
    expect(out).toContain("SMOKE-OK");
    const stub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true }) });
    try {
      const [code, stdout, stderr] = await run(String(stub.url));
      expect(code).toBe(1);
      expect(stdout).not.toContain("SMOKE-OK");
      expect(stderr).toContain("SMOKE-FAIL");
    } finally { stub.stop(true); }
  });
});
