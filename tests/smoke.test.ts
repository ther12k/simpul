import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SIMPUL_DB = join(mkdtempSync(join(tmpdir(), "simpul-")), "test.db");
const { app, LUGAS_PIN } = await import("../src/app");
const { createSimpulTree } = await import("../src/client/api");
const { resolveBindHost } = await import("../src/server");

let server: ReturnType<typeof app.serve>;
let base: string;
beforeAll(() => { server = app.serve({ hostname: resolveBindHost(undefined), port: 0 }); base = String(server.url); });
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
    const api = createSimpulTree(base);
    const got = await api.api.echo({ id: "42" }).get();
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.data.id).toBe("42");
    const posted = await api.api.echo.post({ body: { text: "halo" } });
    expect(posted.ok).toBe(true);
    if (posted.ok) expect(posted.data.text).toBe("halo");
  });

  test("SSE echo + replay cursor", async () => {
    const res = await fetch(`${base}api/events?msg=halo`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    expect(text).toContain("halo");
    await reader.cancel();
    const replay = await fetch(`${base}api/events?msg=halo`, { headers: { "last-event-id": "1" } });
    const r2 = replay.body!.getReader();
    const chunk = new TextDecoder().decode((await r2.read()).value);
    expect(chunk).not.toContain("halo");
    expect(chunk).toContain("ready");
    await r2.cancel();
  });

  test("upload echo with sha256", async () => {
    const fd = new FormData();
    fd.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    const res = await fetch(`${base}api/upload`, { method: "POST", body: fd });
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

  test("bind host is loopback-only by default and refuses public hosts", () => {
    expect(resolveBindHost(undefined)).toBe("127.0.0.1");
    expect(resolveBindHost("")).toBe("127.0.0.1");
    expect(resolveBindHost("::1")).toBe("::1");
    expect(() => resolveBindHost("localhost")).toThrow(/loopback-only/);
    expect(() => resolveBindHost("0.0.0.0")).toThrow(/loopback-only/);
    expect(() => resolveBindHost("192.168.1.10")).toThrow(/loopback-only/);
    expect(new URL(base).hostname).toBe("127.0.0.1");
  });

  test("manual smoke script asserts payload and exits 0 only on success", async () => {
    const proc = Bun.spawn(["bun", "run", "scripts/smoke.ts", base], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).toContain("SMOKE-OK");
  });

  test("manual smoke script exits nonzero without SMOKE-OK on bad payload", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: false }, { status: 500 }),
    });
    try {
      const proc = Bun.spawn(["bun", "run", "scripts/smoke.ts", String(stub.url)], {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).not.toBe(0);
      expect(out).not.toContain("SMOKE-OK");
      expect(err).toContain("SMOKE-FAIL");
    } finally {
      stub.stop(true);
    }
  });
});
