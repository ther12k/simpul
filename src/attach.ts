import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Authority } from "./authority";
import type { Channels } from "./channels";
import { openAIAdapter, type ModelAdapter } from "./bot";

/** Slice 5: attach own bot.
 * Internal: Luna CCS default (zero config) or BYOK OpenAI-compatible
 * endpoint+key. Key AES-256-GCM encrypted, master key env only, never
 * returned. Test-before-save: save needs a fresh successful test token
 * bound to the exact config hash. SSRF guard on BYOK base URL.
 * External: Bearer companion (bot_external) read/post allowed channels
 * only; internal actions denied 403 + audited; suggest.action goes to
 * owner approval (exact args, consume-once). */

type Err = { error: string; status: number };
const err = (error: string, status: number): Err => ({ error, status });

export function migrateAttach(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_model_configs (
      owner_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('luna','byok')),
      base_url TEXT, model TEXT, key_enc TEXT, tested_at INTEGER, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_config_tests (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, config_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS companions (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS companion_channels (
      companion_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      PRIMARY KEY (companion_id, channel_id)
    );
  `);
}

/* ---- crypto ---- */
function masterKey(env = process.env): Buffer {
  const raw = env.SIMPUL_MASTER_KEY;
  if (!raw) throw new Error("SIMPUL_MASTER_KEY not configured (base64/hex 32 bytes)");
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("SIMPUL_MASTER_KEY must decode to 32 bytes");
  return buf;
}
export function encryptSecret(plain: string, env = process.env): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(env), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"),
    ct.toString("base64url")].join(".");
}
export function decryptSecret(enc: string, env = process.env): string {
  const [v, iv, tag, ct] = enc.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("bad ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", masterKey(env), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/* ---- SSRF guard ---- */
export function isPrivateIp(ip: string): boolean {
  if (ip.includes(":")) {
    const low = ip.toLowerCase();
    return low === "::1" || low.startsWith("fe8") || low.startsWith("fe9") ||
      low.startsWith("fea") || low.startsWith("feb") || low.startsWith("fc") ||
      low.startsWith("fd") || low.startsWith("::ffff:127.") || low.startsWith("::ffff:10.") ||
      low.startsWith("::ffff:192.168.") || /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(low);
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b! >= 64 && b! <= 127) || a! >= 224;
}
export type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) =>
  (await lookup(host, { all: true })).map((r) => r.address);

export async function assertSafeBaseUrl(
  raw: string, env = process.env, resolve: Resolver = defaultResolver,
): Promise<{ url: URL } | Err> {
  let url: URL;
  try { url = new URL(raw); } catch { return err("Invalid base URL", 422); }
  const allowlist = (env.SIMPUL_BYOK_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = allowlist.includes(url.hostname);
  if (url.protocol !== "https:" && !allowed) return err("BYOK base URL must be https", 422);
  if (url.username || url.password) return err("Credentials in URL not allowed", 422);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!allowed && (host === "localhost" || host.endsWith(".local") ||
      host.endsWith(".internal") || host === "metadata.google.internal"))
    return err("Private/local host blocked (SSRF)", 422);
  if (isIP(host)) {
    if (!allowed && isPrivateIp(host)) return err("Private IP blocked (SSRF)", 422);
  } else if (!allowed) {
    let addrs: string[];
    try { addrs = await resolve(host); } catch { return err("Cannot resolve BYOK host", 422); }
    if (!addrs.length || addrs.some(isPrivateIp))
      return err("BYOK host resolves to private IP (SSRF)", 422);
  }
  return { url };
}

export type AttachOpts = {
  env?: NodeJS.ProcessEnv; now?: () => number; resolve?: Resolver;
  fetchFn?: typeof fetch;
};

export function createAttach(db: Database, channels: Channels, authority: Authority, opts: AttachOpts = {}) {
  migrateAttach(db);
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const fetchFn = opts.fetchFn ?? fetch;
  const audit = (actor: string, owner: string | null, action: string, target?: string, detail?: unknown) =>
    authority.audit(actor, owner, action, target, detail);

  const configHash = (baseUrl: string, model: string, apiKey: string) =>
    sha256(`${baseUrl}\n${model}\n${sha256(apiKey)}`);

  /** Live test ping (mockable). Returns testId bound to exact config. */
  async function testByok(ownerId: string, input: { baseUrl: string; model: string; apiKey: string }) {
    const safe = await assertSafeBaseUrl(input.baseUrl, env, opts.resolve);
    if ("error" in safe) return safe;
    const base = input.baseUrl.replace(/\/$/, "");
    let res: Response;
    try {
      res = await fetchFn(`${base}/chat/completions`, {
        method: "POST", signal: AbortSignal.timeout(15_000), redirect: "error",
        headers: { "content-type": "application/json", authorization: `Bearer ${input.apiKey}` },
        body: JSON.stringify({ model: input.model, max_tokens: 1,
          messages: [{ role: "user", content: "ping" }] }),
      });
    } catch (e) { return err(`BYOK test failed: ${e instanceof Error ? e.message : e}`, 502); }
    if (!res.ok) return err(`BYOK test failed: HTTP ${res.status}`, 502);
    const id = crypto.randomUUID();
    db.query("INSERT INTO model_config_tests VALUES (?,?,?,?)")
      .run(id, ownerId, configHash(base, input.model, input.apiKey), now() + 600_000);
    audit(ownerId, ownerId, "bot.byok_test_ok", base, { model: input.model });
    return { testId: id, expiresAt: now() + 600_000 };
  }

  function saveByok(ownerId: string, input: { baseUrl: string; model: string; apiKey: string; testId: string }) {
    const base = input.baseUrl.replace(/\/$/, "");
    const t = db.query("SELECT * FROM model_config_tests WHERE id=? AND owner_id=?")
      .get(input.testId, ownerId) as any;
    if (!t || now() >= t.expires_at) return err("Test expired; run test again before save", 422);
    if (t.config_hash !== configHash(base, input.model, input.apiKey))
      return err("Config changed since test; test again", 422);
    let keyEnc: string;
    try { keyEnc = encryptSecret(input.apiKey, env); }
    catch (e) { return err(e instanceof Error ? e.message : "encrypt failed", 500); }
    db.transaction(() => {
      db.query(`INSERT INTO user_model_configs VALUES (?,'byok',?,?,?,?,?)
        ON CONFLICT(owner_id) DO UPDATE SET kind='byok',base_url=excluded.base_url,
        model=excluded.model,key_enc=excluded.key_enc,tested_at=excluded.tested_at,
        updated_at=excluded.updated_at`)
        .run(ownerId, base, input.model, keyEnc, now(), now());
      db.query("DELETE FROM model_config_tests WHERE id=?").run(input.testId);
    })();
    audit(ownerId, ownerId, "bot.byok_saved", base, { model: input.model });
    return { config: getConfig(ownerId) };
  }

  function useLuna(ownerId: string) {
    db.query(`INSERT INTO user_model_configs VALUES (?,'luna',NULL,NULL,NULL,NULL,?)
      ON CONFLICT(owner_id) DO UPDATE SET kind='luna',base_url=NULL,model=NULL,
      key_enc=NULL,tested_at=NULL,updated_at=excluded.updated_at`).run(ownerId, now());
    audit(ownerId, ownerId, "bot.luna_default", ownerId);
    return { config: getConfig(ownerId) };
  }

  /** Public view: never key material. */
  function getConfig(ownerId: string) {
    const r = db.query("SELECT * FROM user_model_configs WHERE owner_id=?").get(ownerId) as any;
    if (!r) return { kind: "luna" as const, baseUrl: null, model: null, hasKey: false, testedAt: null };
    return { kind: r.kind as "luna" | "byok", baseUrl: r.base_url, model: r.model,
      hasKey: Boolean(r.key_enc), testedAt: r.tested_at };
  }

  /** Adapter for owner's internal bot; null = Luna default. */
  function adapterFor(ownerId: string): ModelAdapter | null {
    const r = db.query("SELECT * FROM user_model_configs WHERE owner_id=? AND kind='byok'")
      .get(ownerId) as any;
    if (!r?.key_enc) return null;
    return openAIAdapter({ baseUrl: r.base_url, model: r.model,
      apiKey: decryptSecret(r.key_enc, env), fetchFn, label: "BYOK" });
  }

  /* ---- external companion (Bearer) ---- */
  const COMPANION_SCOPES = ["read", "chat.write"];
  function attachCompanion(ownerId: string, input: { name: string; channelIds: string[]; scopes?: string[] }) {
    const scopes = (input.scopes ?? COMPANION_SCOPES).filter((s) => COMPANION_SCOPES.includes(s));
    if (!scopes.includes("read")) return err("Companion needs read scope", 422);
    for (const cid of input.channelIds) {
      if (!channels.isMember(cid, ownerId)) return err(`Owner not member of ${cid}`, 403);
    }
    const id = `ext:${crypto.randomUUID()}`;
    const token = `simpul_ext_${randomBytes(32).toString("base64url")}`;
    db.transaction(() => {
      db.query("INSERT INTO users (id,name,role,created_at) VALUES (?,?, 'member',?)")
        .run(id, input.name, now());
      db.query("INSERT INTO companions VALUES (?,?,?,?,?,?,NULL,NULL)")
        .run(id, ownerId, input.name, sha256(token), JSON.stringify(scopes), now());
      for (const cid of input.channelIds) {
        db.query("INSERT INTO companion_channels VALUES (?,?)").run(id, cid);
        channels.addMemberAsSystem(cid, id);
      }
    })();
    authority.ensurePrincipal(id, "bot_external", ownerId, scopes);
    audit(ownerId, ownerId, "companion.attached", id, { name: input.name, scopes, channels: input.channelIds });
    return { companion: { id, name: input.name, scopes, channelIds: input.channelIds }, token };
  }

  function listCompanions(ownerId: string) {
    return (db.query("SELECT * FROM companions WHERE owner_id=? ORDER BY created_at").all(ownerId) as any[])
      .map((r) => ({ id: r.id, name: r.name, scopes: JSON.parse(r.scopes),
        channelIds: (db.query("SELECT channel_id FROM companion_channels WHERE companion_id=?")
          .all(r.id) as any[]).map((c) => c.channel_id),
        createdAt: r.created_at, revokedAt: r.revoked_at, lastUsedAt: r.last_used_at }));
  }

  function revokeCompanion(ownerId: string, id: string) {
    const r = db.query("SELECT * FROM companions WHERE id=? AND owner_id=?").get(id, ownerId) as any;
    if (!r) return err("Companion not found", 404);
    if (r.revoked_at) return { ok: true, alreadyRevoked: true };
    db.transaction(() => {
      db.query("UPDATE companions SET revoked_at=? WHERE id=?").run(now(), id);
      for (const c of db.query("SELECT channel_id FROM companion_channels WHERE companion_id=?").all(id) as any[])
        channels.removeMemberAsSystem(c.channel_id, id);
    })();
    audit(ownerId, ownerId, "companion.revoked", id);
    return { ok: true };
  }

  /** Bearer auth. Constant-shape: hash lookup, revoked = 401. */
  function authenticateCompanion(authHeader: string | null) {
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (!token) return null;
    const r = db.query("SELECT * FROM companions WHERE token_hash=?").get(sha256(token)) as any;
    if (!r || r.revoked_at) return null;
    const a = Buffer.from(sha256(token)), b = Buffer.from(r.token_hash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    db.query("UPDATE companions SET last_used_at=? WHERE id=?").run(now(), r.id);
    return { id: r.id as string, ownerId: r.owner_id as string, name: r.name as string,
      scopes: JSON.parse(r.scopes) as string[],
      channelIds: (db.query("SELECT channel_id FROM companion_channels WHERE companion_id=?")
        .all(r.id) as any[]).map((c) => c.channel_id as string) };
  }
  type Companion = NonNullable<ReturnType<typeof authenticateCompanion>>;

  /** Companion action gate: read/post allowed channels; anything internal
   * (structure/task/doc/ui/delete) = 403 + audit. suggest.* -> approval. */
  function companionAction(c: Companion, action: string, args: Record<string, unknown>) {
    const channelId = typeof args.channelId === "string" ? args.channelId : null;
    if (action.startsWith("suggest.")) {
      const inner = action.slice("suggest.".length);
      const approval = authority.requestApproval({ action: inner,
        args: { ...args, suggestedBy: c.id }, requestedBy: c.id,
        approverId: c.ownerId, channelId, suggested: true });
      audit(c.id, c.ownerId, "companion.suggest", inner, { approvalId: approval.id });
      return { status: 202, body: { approvalRequired: true, approvalId: approval.id,
        action: inner, expiresAt: approval.expiresAt } };
    }
    const decision = authority.authorize({ actorId: c.id, action, channelId });
    const inAllowed = channelId !== null && c.channelIds.includes(channelId);
    if (!decision.allow || (channelId !== null && !inAllowed) ||
        (action === "message.post" && !inAllowed)) {
      const reason = !decision.allow ? decision.reason : "Channel not in companion allowlist";
      audit(c.id, c.ownerId, "companion.denied", action, { reason, channelId });
      return { status: 403, body: { error: `Companion denied: ${reason}` } };
    }
    if (action === "message.post" || action === "thread.reply") {
      const r = channels.postMessage({ channelId: channelId!, authorId: c.id,
        body: String(args.body ?? ""),
        parentId: action === "thread.reply" ? Number(args.parentId) : undefined });
      if ("error" in r) return { status: r.status, body: { error: r.error } };
      audit(c.id, c.ownerId, "companion.message_post", channelId ?? undefined);
      return { status: 201, body: { message: r.message } };
    }
    if (action === "message.list" || action === "channel.read") {
      const r = channels.listMessages(channelId!, c.id);
      if ("error" in r) return { status: r.status, body: { error: r.error } };
      return { status: 200, body: { messages: r.messages } };
    }
    audit(c.id, c.ownerId, "companion.denied", action, { reason: "not companion action" });
    return { status: 403, body: { error: "Companion denied: not a companion action" } };
  }

  return { testByok, saveByok, useLuna, getConfig, adapterFor,
    attachCompanion, listCompanions, revokeCompanion,
    authenticateCompanion, companionAction };
}
export type Attach = ReturnType<typeof createAttach>;
