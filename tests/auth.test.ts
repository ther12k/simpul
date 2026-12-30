import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { createApp } from "../src/app";
import { VirtualAuthenticator, authHeaders, loginPasskey, registerPasskey } from "./helpers/authenticator";

const dbPath = join(mkdtempSync(join(tmpdir(), "simpul-auth-")), "test.db");
const app = createApp(openDb(dbPath));
let server: ReturnType<typeof app.serve>;
let base: string;
beforeAll(() => { server = app.serve({ port: 0 }); base = String(server.url); });
afterAll(() => server.stop(true));

describe("slice 0b passkey auth", () => {
  let adminCookie = "";
  let adminAuth: VirtualAuthenticator;

  test("status: bootstrap open, anon /api/me 401, guarded routes 401", async () => {
    const status = await (await fetch(`${base}api/auth/status`)).json() as any;
    expect(status.bootstrap).toBe(true);
    expect(status.user).toBeNull();
    expect((await fetch(`${base}api/me`)).status).toBe(401);
    expect((await fetch(`${base}api/events`)).status).toBe(401);
    const echo = await fetch(`${base}api/echo`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ text: "x" }),
    });
    expect(echo.status).toBe(401);
  });

  test("CSRF: bad origin rejected on auth POST", async () => {
    const res = await fetch(`${base}api/auth/register/options`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ name: "Evil" }),
    });
    expect(res.status).toBe(403);
    const noOrigin = await fetch(`${base}api/auth/login/options`, { method: "POST", body: "{}" });
    expect(noOrigin.status).toBe(403);
  });

  test("bootstrap: first passkey register -> admin + httpOnly session cookie", async () => {
    const { res, cookie, authenticator, body } = await registerPasskey(base, "Rizky");
    expect(res.status).toBe(201);
    expect(body.user.name).toBe("Rizky");
    expect(body.user.role).toBe("admin");
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("simpul-session=");
    expect(setCookie.toLowerCase()).toContain("httponly");
    expect(setCookie.toLowerCase()).toContain("samesite=lax");
    expect(setCookie).toContain("Max-Age=604800");
    adminCookie = cookie; adminAuth = authenticator;
    const me = await (await fetch(`${base}api/me`, { headers: { cookie } })).json() as any;
    expect(me.user.role).toBe("admin");
    const status = await (await fetch(`${base}api/auth/status`)).json() as any;
    expect(status.bootstrap).toBe(false);
  });

  test("registration closed after bootstrap without invite/session", async () => {
    const { res } = await registerPasskey(base, "Stranger");
    expect(res.status).toBe(403);
  });

  test("login with passkey assertion -> new session; replayed challenge rejected", async () => {
    const { res, cookie } = await loginPasskey(base, adminAuth);
    expect(res.status).toBe(200);
    expect(cookie).toContain("simpul-session=");
    expect(cookie).not.toBe(adminCookie);
    const me = await fetch(`${base}api/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    // Same assertion again: challenge single-use + counter must increase.
    const opt = await (await fetch(`${base}api/auth/login/options`, {
      method: "POST", headers: authHeaders, body: "{}",
    })).json() as any;
    const assertion = await adminAuth.assertionResponse(opt.challenge);
    const payload = JSON.stringify({ challenge: opt.challenge, response: assertion });
    const first = await fetch(`${base}api/auth/login/verify`, { method: "POST", headers: authHeaders, body: payload });
    expect(first.status).toBe(200);
    const replay = await fetch(`${base}api/auth/login/verify`, { method: "POST", headers: authHeaders, body: payload });
    expect(replay.status).toBe(401);
  });

  test("unknown credential login 401", async () => {
    const stranger = await VirtualAuthenticator.create();
    const { res } = await loginPasskey(base, stranger);
    expect(res.status).toBe(401);
  });

  test("add second passkey while logged in (self mode)", async () => {
    const { res, body } = await registerPasskey(base, "ignored", {}, adminCookie);
    expect(res.status).toBe(201);
    expect(body.user.name).toBe("Rizky");
  });

  test("logout destroys session server-side", async () => {
    const { cookie } = await loginPasskey(base, adminAuth);
    expect((await fetch(`${base}api/me`, { headers: { cookie } })).status).toBe(200);
    const out = await fetch(`${base}api/auth/logout`, {
      method: "POST", headers: { ...authHeaders, cookie }, body: "{}",
    });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await fetch(`${base}api/me`, { headers: { cookie } })).status).toBe(401);
  });

  test("expired session rejected (absolute expiry in store)", async () => {
    const { cookie } = await loginPasskey(base, adminAuth);
    const db = openDb(dbPath);
    db.query("UPDATE sessions SET expires_at = ?, last_seen_at = ?")
      .run(Date.now() - 1000, Date.now() - 2000);
    db.close();
    expect((await fetch(`${base}api/me`, { headers: { cookie } })).status).toBe(401);
  });
});
