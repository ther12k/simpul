import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { DELETED_USER } from "./retention";
import {
  createPasskeyManager,
  createSessionManager,
  csrfGuard,
  parseCookies,
  createMemoryRateLimitStore,
  rateLimit,
  type CeremonyBinding,
  type ChallengeStore,
  type PasskeyCredential,
  type SessionRecord,
  type SessionStore,
} from "lugas";

export type Role = "admin" | "member";
export type SessionData = { userId: string };
export type User = { id: string; name: string; role: Role; createdAt: number };

export const ORIGIN = process.env.SIMPUL_ORIGIN ?? "http://localhost:3000";
const RP_ID = new URL(ORIGIN).hostname;
// Read lazily: tests set env after module import; deploys set it before start.
const inviteCode = () => process.env.SIMPUL_INVITE_CODE;
const SESSION_MAX_AGE = Number(process.env.SIMPUL_SESSION_MAX_AGE_SECONDS ?? 7 * 24 * 3600);
const SESSION_IDLE = Number(process.env.SIMPUL_SESSION_IDLE_SECONDS ?? 24 * 3600);

export function migrateAuth(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','member')),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS passkey_credentials (
      credential_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL, counter INTEGER NOT NULL,
      transports TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY, data TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_challenges (
      challenge TEXT PRIMARY KEY, expires_at INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'authentication', user_id TEXT
    );
    CREATE TABLE IF NOT EXISTS pending_registrations (
      challenge TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      role TEXT NOT NULL, mode TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
  `);
  const cols = db.query("PRAGMA table_info(auth_challenges)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "kind")) db.exec("ALTER TABLE auth_challenges ADD COLUMN kind TEXT NOT NULL DEFAULT 'authentication'");
  if (!cols.some((c) => c.name === "user_id")) db.exec("ALTER TABLE auth_challenges ADD COLUMN user_id TEXT");
}

function sessionStore(db: Database): SessionStore<SessionData> {
  const toRecord = (row: any): SessionRecord<SessionData> => ({
    data: JSON.parse(row.data), createdAt: row.created_at,
    expiresAt: row.expires_at, lastSeenAt: row.last_seen_at,
  });
  return {
    get: (key) => {
      const row = db.query("SELECT * FROM sessions WHERE key = ?").get(key) as any;
      return row ? toRecord(row) : null;
    },
    set: (key, r) => {
      const saved = db.query(`INSERT INTO sessions (key,data,created_at,expires_at,last_seen_at)
        SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?)
        ON CONFLICT(key) DO UPDATE SET data=excluded.data,
        created_at=excluded.created_at, expires_at=excluded.expires_at, last_seen_at=excluded.last_seen_at`)
        .run(key, JSON.stringify(r.data), r.createdAt, r.expiresAt, r.lastSeenAt, r.data.userId);
      if (!saved.changes) throw new Error("Account no longer exists");
    },
    delete: (key) => { db.query("DELETE FROM sessions WHERE key = ?").run(key); },
    consume: (key) => {
      const row = db.query("DELETE FROM sessions WHERE key = ? RETURNING *").get(key) as any;
      return row ? toRecord(row) : null;
    },
    touch: (key, lastSeenAt) => {
      const res = db.query("UPDATE sessions SET last_seen_at = ? WHERE key = ?").run(lastSeenAt, key);
      return res.changes > 0;
    },
  };
}

function challengeStore(db: Database): ChallengeStore {
  return {
    put: (challenge, expiresAt, binding: CeremonyBinding) => {
      db.query("DELETE FROM auth_challenges WHERE expires_at < ?").run(Date.now());
      db.query("INSERT OR REPLACE INTO auth_challenges VALUES (?,?,?,?)")
        .run(challenge, expiresAt, binding.kind, binding.userId ?? null);
    },
    take: (challenge) => {
      const row = db.query("DELETE FROM auth_challenges WHERE challenge = ? RETURNING *")
        .get(challenge) as { expires_at: number; kind: string; user_id: string | null } | null;
      if (!row || Date.now() >= row.expires_at) return undefined;
      return row.kind === "registration"
        ? { kind: "registration" as const, userId: row.user_id! }
        : { kind: "authentication" as const, userId: row.user_id ?? undefined };
    },
  };
}

export function createAuth(db: Database) {
  migrateAuth(db);
  const passkeys = createPasskeyManager({
    rpId: RP_ID, rpName: "Simpul", origins: [ORIGIN],
    challengeStore: challengeStore(db), requireUserVerification: true,
  });
  const secure = ORIGIN.startsWith("https://");
  const cookieName = secure ? "__Host-session" : "simpul-session";
  const sessions = createSessionManager<SessionData>({
    store: sessionStore(db),
    maxAgeSeconds: SESSION_MAX_AGE, idleTimeoutSeconds: SESSION_IDLE,
    sameSite: "lax",
    // __Host- Secure cookie on https; plain name for local http dev.
    secure, cookieName,
  });
  // Streams must check revocation without counting a heartbeat as user activity.
  const sessionCheck = (request: Request, userId: string) => {
    const token = parseCookies(request)[cookieName] ?? "";
    const key = createHash("sha256").update(token).digest("hex");
    return () => {
      const row = db.query(`SELECT expires_at,last_seen_at FROM sessions WHERE key=?
        AND json_extract(data,'$.userId')=?`).get(key, userId) as
        {expires_at: number; last_seen_at: number} | null;
      const at = Date.now();
      return !!row && at < row.expires_at &&
        (SESSION_IDLE === 0 || at - row.last_seen_at < SESSION_IDLE * 1000);
    };
  };
  const csrf = csrfGuard({ trustedOrigins: [ORIGIN] });
  const authRate = rateLimit({
    limit: 60, windowMs: 60_000, store: createMemoryRateLimitStore(), keyPrefix: "auth:",
  });

  const userCount = () =>
    (db.query("SELECT COUNT(*) AS n FROM users WHERE id!=? AND id NOT LIKE 'bot:%' AND id NOT LIKE 'ext:%'")
      .get(DELETED_USER) as { n: number }).n;
  const getUser = (id: string): User | null => {
    const row = db.query("SELECT * FROM users WHERE id = ?").get(id) as any;
    return row ? { id: row.id, name: row.name, role: row.role, createdAt: row.created_at } : null;
  };
  const credentialById = (id: string): (PasskeyCredential & { userId: string }) | null => {
    const row = db.query("SELECT * FROM passkey_credentials WHERE credential_id = ?").get(id) as any;
    return row ? {
      credentialId: row.credential_id, publicKey: row.public_key, counter: row.counter,
      transports: row.transports ? JSON.parse(row.transports) : undefined, userId: row.user_id,
    } : null;
  };

  return {
    passkeys, sessions, sessionCheck, csrf, authRate, userCount, getUser, credentialById,
    get inviteCode() { return inviteCode(); },
  };
}

export type Auth = ReturnType<typeof createAuth>;
