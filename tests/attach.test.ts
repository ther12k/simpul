import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { openDb } from "../src/db";
import { migrateAuth } from "../src/auth";
import { createChannels } from "../src/channels";
import { migrateEvents } from "../src/events";
import { createAuthority } from "../src/authority";
import { createAttach, encryptSecret, decryptSecret, assertSafeBaseUrl, isPrivateIp } from "../src/attach";
import { createModelBudget, estimatePromptTokens } from "../src/bot-budget";

const env = { SIMPUL_MASTER_KEY: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv;
const publicResolve = async () => ["93.184.216.34"];
const mockFetch = (async (url: any, init: any) => {
  expect(String(url)).toEndWith("/chat/completions");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-test-123");
  expect(new Headers(init.headers).get("host")).toBe("api.example.com");
  expect(init.redirect).toBe("error");
  expect(init.tls.serverName).toBe("api.example.com");
  expect(new URL(url).hostname).toBe("93.184.216.34");
  return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }),
    { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

function setup() {
  const db = openDb(":memory:");
  migrateAuth(db); migrateEvents(db);
  db.query("INSERT INTO users VALUES ('u1','Rizky','admin',0),('u2','Ana','member',0)").run();
  const channels = createChannels(db);
  const authority = createAuthority(db);
  const attach = createAttach(db, channels, authority,
    { env, resolve: publicResolve, fetchFn: mockFetch });
  const ch = channels.createChannel({ kind: "channel", name: "general", creatorId: "u1" }) as any;
  const other = channels.createChannel({ kind: "channel", name: "secret", creatorId: "u1" }) as any;
  return { db, channels, authority, attach, channelId: ch.channel.id, otherId: other.channel.id };
}

describe("slice5 attach", () => {
  test("AES-GCM roundtrip, no plaintext in ciphertext", () => {
    const enc = encryptSecret("sk-test-123", env);
    expect(enc).not.toContain("sk-test-123");
    expect(decryptSecret(enc, env)).toBe("sk-test-123");
    expect(() => decryptSecret(enc, { SIMPUL_MASTER_KEY: randomBytes(32).toString("base64") } as any)).toThrow();
  });

  test("SSRF: private/local/http/metadata blocked, public https ok", async () => {
    for (const bad of ["http://api.example.com/v1", "https://127.0.0.1/v1",
      "https://10.0.0.5/v1", "https://192.168.1.1/v1", "https://169.254.169.254/latest",
      "https://localhost/v1", "https://foo.local/v1", "https://[::1]/v1",
      "https://user:pass@api.example.com/v1"])
      expect("error" in await assertSafeBaseUrl(bad, env, publicResolve)).toBe(true);
    const rebinding = await assertSafeBaseUrl("https://evil.example.com/v1", env, async () => ["10.1.2.3"]);
    expect("error" in rebinding).toBe(true);
    expect("url" in await assertSafeBaseUrl("https://api.example.com/v1", env, publicResolve)).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });

  test("BYOK test-before-save mock, encrypted at rest, config hides key", async () => {
    const { db, attach } = setup();
    const cfg = { baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "sk-test-123" };
    // Save without test rejected.
    expect((attach.saveByok("u1", { ...cfg, testId: "nope" }) as any).status).toBe(422);
    const t = await attach.testByok("u1", cfg) as any;
    expect(t.testId).toBeTruthy();
    // Changed config after test rejected.
    expect((attach.saveByok("u1", { ...cfg, model: "m2", testId: t.testId }) as any).status).toBe(422);
    const saved = attach.saveByok("u1", { ...cfg, testId: t.testId }) as any;
    expect(saved.config).toMatchObject({ kind: "byok", model: "m1", hasKey: true });
    expect(JSON.stringify(saved)).not.toContain("sk-test-123");
    const row = db.query("SELECT key_enc FROM user_model_configs WHERE owner_id='u1'").get() as any;
    expect(row.key_enc).not.toContain("sk-test-123");
    expect(decryptSecret(row.key_enc, env)).toBe("sk-test-123");
    // Adapter uses decrypted key against mock.
    const reply = await attach.adapterFor("u1")!.chat(
      { system: "s", user: "ping", tools: [], maxOutputTokens: 64, signal: AbortSignal.timeout(5000) });
    expect(reply.content).toBe("pong");
    // Back to Luna default clears key.
    expect(attach.useLuna("u1").config).toMatchObject({ kind: "luna", hasKey: false });
    expect(attach.adapterFor("u1")).toBeNull();
  });

  test("companion read/post allowed only, internal 403 audit, suggest approval, revoke", () => {
    const { db, channels, authority, attach, channelId, otherId } = setup();
    const r = attach.attachCompanion("u1", { name: "DotCompanion", channelIds: [channelId],
      scopes: ["read", "chat.write", "suggest.write"] }) as any;
    expect(r.token).toStartWith("simpul_ext_");
    const stored = db.query("SELECT token_hash FROM companions WHERE id=?").get(r.companion.id) as any;
    expect(stored.token_hash).not.toContain(r.token);
    const c = attach.authenticateCompanion(`Bearer ${r.token}`)!;
    expect(c).toBeTruthy();
    expect(attach.authenticateCompanion("Bearer wrong")).toBeNull();

    expect(attach.companionAction(c, "message.post", { channelId, body: "hello from companion" }).status).toBe(201);
    expect(attach.companionAction(c, "message.list", { channelId }).status).toBe(200);
    // Not in allowlist.
    expect(attach.companionAction(c, "message.post", { channelId: otherId, body: "x" }).status).toBe(403);
    // Internal actions denied.
    for (const [action, args] of [
      ["channel.create", { name: "nope" }], ["channel.delete", { channelId }],
      ["task.create", { channelId, title: "x" }], ["ui.present_doc", { channelId, docId: "d" }],
      ["doc.upload", { channelId }], ["channel.member_add", { channelId }],
    ] as const)
      expect(attach.companionAction(c, action, args as any).status).toBe(403);
    const denied = db.query("SELECT COUNT(*) c FROM audit_logs WHERE action='companion.denied'").get() as any;
    expect(denied.c).toBeGreaterThanOrEqual(7);

    // Suggest -> owner approval, exact args executed by approver path.
    const sug = attach.companionAction(c, "suggest.channel.create", { name: "suggested-chan" });
    expect(sug.status).toBe(202);
    const approvalId = (sug.body as any).approvalId;
    const approved = authority.approve(approvalId, "u1", (action, args) => {
      const created = channels.createChannel({ kind: "channel", name: String(args.name), creatorId: "u1" }) as any;
      return { channelId: created.channel.id };
    }) as any;
    expect(approved.result.channelId).toBeTruthy();
    expect(authority.approve(approvalId, "u1", () => ({}) as any)).toMatchObject({ status: 409 });

    // Revoke kills token + membership.
    expect(attach.revokeCompanion("u1", r.companion.id)).toMatchObject({ ok: true });
    expect(attach.authenticateCompanion(`Bearer ${r.token}`)).toBeNull();
    expect(channels.isMember(channelId, r.companion.id)).toBe(false);
  });

  test("companion attach rejects channels owner not in + scope narrowing", () => {
    const { channels, attach } = setup();
    const foreign = channels.createChannel({ kind: "channel", name: "ana", creatorId: "u2" }) as any;
    expect((attach.attachCompanion("u1", { name: "X", channelIds: [foreign.channel.id] }) as any).status).toBe(403);
    const mine = channels.createChannel({ kind: "channel", name: "mine", creatorId: "u1" }) as any;
    const ro = attach.attachCompanion("u1",
      { name: "ReadOnly", channelIds: [mine.channel.id], scopes: ["read"] }) as any;
    const c = attach.authenticateCompanion(`Bearer ${ro.token}`)!;
    expect(attach.companionAction(c, "message.post", { channelId: mine.channel.id, body: "x" }).status).toBe(403);
    expect(attach.companionAction(c, "message.list", { channelId: mine.channel.id }).status).toBe(200);
  });

  test("companion history and suggestions require live owner access and supported exact args", () => {
    const { db, attach, channels, authority, channelId, otherId } = setup();
    const attached = attach.attachCompanion("u1", { name: "Scout", channelIds: [channelId, channelId],
      scopes: ["read", "chat.write", "suggest.write"] });
    if ("error" in attached) throw new Error(attached.error);
    expect(attached.companion.channelIds).toEqual([channelId]);
    const c = attach.authenticateCompanion(`Bearer ${attached.token}`)!;
    expect(attach.companionAction(c, "thread.reply", { body: "missing channel" }).status).toBe(403);
    expect(attach.companionAction(c, "suggest.doc.read", { docId: "missing" }).status).toBe(403);
    expect(attach.companionAction(c, "suggest.task.create", { channelId: otherId, title: "not allowed" }).status).toBe(403);
    expect(attach.companionAction(c, "suggest.channel.create", { name: "test", actorId: "u2" }).status).toBe(422);
    const r = attach.companionAction(c, "suggest.task.create", { channelId, title: "suggested" });
    expect(r.status).toBe(202);
    channels.removeMemberAsSystem(channelId, "u1");
    expect(attach.companionAction(c, "message.list", { channelId }).status).toBe(403);
    expect(authority.approve((r.body as any).approvalId, "u1", () => { throw new Error("must not execute"); }))
      .toMatchObject({ status: 403 });
    const suggestion = attach.companionAction(c, "suggest.channel.create", { name: "test" });
    expect(suggestion.status).toBe(202);
    attach.revokeCompanion("u1", c.id);
    expect(authority.approve((suggestion.body as any).approvalId, "u1", () => { throw new Error("must not execute"); }))
      .toMatchObject({ status: 403 });
    db.close();
  });

  test("BYOK probes share the owner's worker budget and cannot refund reservations", async () => {
    const { db, channels, authority } = setup();
    try {
      const prompt = estimatePromptTokens({ messages: [{ role: "user", content: "ping" }] });
      const budget = createModelBudget(db, Date.now, { dailyTokenCap: prompt + 2, maxOutputTokens: 1 });
      budget.reserve("u1", 1, 1);
      let requests = 0;
      const attach = createAttach(db, channels, authority, { env, budget, resolve: publicResolve,
        fetchFn: Object.assign(async () => {
          requests++;
          return Response.json({ choices: [{ message: { content: "ok" } }],
            usage: { prompt_tokens: 1, completion_tokens: 0 } });
        }, { preconnect: fetch.preconnect }) });
      const cfg = { baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "sk-test-123" };
      expect(await attach.testByok("u1", cfg)).toMatchObject({ status: 429, error: "daily_token_cap" });
      expect(requests).toBe(0);
      expect(await attach.testByok("u2", cfg)).toHaveProperty("testId");
      expect(() => budget.reserve("u2", 1, 1)).toThrow("daily_token_cap");
      expect(db.query("SELECT tokens FROM bot_daily_usage WHERE owner_id='u2'").values()).toEqual([[prompt + 1]]);
      expect(requests).toBe(1);
    } finally { db.close(); }
  });

  test("BYOK runtime fails closed on changed DNS/policy, with no fallback fetch", async () => {
    const { db, channels, authority } = setup();
    const cfg = { baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "sk-test-123" };
    let addresses = ["93.184.216.34"];
    let requests = 0;
    const attach = createAttach(db, channels, authority, { env, resolve: async () => addresses,
      fetchFn: Object.assign(async (...args: Parameters<typeof fetch>) => { requests++; return mockFetch(...args); },
        { preconnect: fetch.preconnect }) });
    const tested = await attach.testByok("u1", cfg);
    if ("error" in tested) throw new Error(tested.error);
    expect(attach.saveByok("u1", { ...cfg, testId: tested.testId })).toHaveProperty("config.kind", "byok");
    addresses = ["127.0.0.1"];
    await expect(attach.adapterFor("u1")!.chat({ user: "test", system: "test", tools: [], maxOutputTokens: 64, signal: AbortSignal.timeout(1000) }))
      .rejects.toThrow("private");
    expect(requests).toBe(1);
    expect("error" in await assertSafeBaseUrl("http://api.example.com/v1",
      { ...env, SIMPUL_BYOK_ALLOWLIST: "api.example.com" }, publicResolve)).toBe(true);
    expect(isPrivateIp("::ffff:c0a8:1")).toBe(true);
    db.close();
  });
});
