import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { EventHub } from "./events";

/** Slice 3: deny-default authority + approval tiers.
 * Every action is catalogued with a tier; unknown action = deny.
 * Tier1 read: auto. Tier2 reversible write: auto + audit.
 * Tier3 destructive/external: exact-args approval, consume-once, 15min.
 * Authority = principal type ∩ owner ∩ membership ∩ scope.
 * External companion bots: read + chat only, never structural. */

export type PrincipalType = "human" | "bot_internal" | "bot_external";
export type Tier = 1 | 2 | 3;

export const MCP_SCOPES = ["read", "chat.write", "task.read", "task.write", "doc.read", "doc.write", "structure.write",
  "sidebar.write", "space.read", "space.write", "destructive.request"] as const;
export const COMPANION_SCOPES = [...MCP_SCOPES, "suggest.write"] as const;

export const ACTION_TIERS: Record<string, Tier> = {
  "channel.list": 1, "channel.read": 1, "message.list": 1, "message.search": 1,
  "task.list": 1, "task.read": 1, "approval.list": 1, "doc.list": 1, "doc.read": 1,
  "channel.create": 2, "channel.member_add": 2, "message.post": 2, "thread.reply": 2,
  "task.create": 2, "task.update": 2, "task.complete": 2, "task.checklist": 2,
  "doc.upload": 2, "ui.present_doc": 2,
  "channel.update": 2, "member.list": 1, "member.directory": 1, "channel.member_role": 3,
  "message.edit": 2, "message.read_state": 2, "message.delete": 3,
  "sidebar.list": 1, "sidebar.update": 2, "group.create": 2, "group.update": 2, "group.delete": 3,
  "channel.delete": 3, "channel.member_remove": 3, "task.delete": 3, "doc.delete": 3,
  "space.list": 1, "space.read": 1, "space.templates": 1, "space.create": 2, "space.update": 2,
  "space.rollback": 2, "space.share": 2, "space.present": 2, "approval.status": 1,
};
export const tierOf = (action: string): Tier | null => Object.hasOwn(ACTION_TIERS, action) ? ACTION_TIERS[action]! : null;
export const roleFor = (action: string): ("owner" | "admin")[] | undefined =>
  action === "channel.member_role" ? ["owner"] :
    ["channel.delete", "channel.update", "channel.member_add", "channel.member_remove", "member.directory", "message.delete", "doc.delete"].includes(action)
      ? ["owner", "admin"] : undefined;
export const COMPANION_SUGGESTIONS = new Set(["channel.create", "task.create"]);
const COMPANION_ACTIONS = new Set(["channel.list", "channel.read", "message.list", "message.post", "thread.reply"]);

/** Scope each action needs. Deny if principal lacks it. */
const ACTION_SCOPE: Record<string, string> = {
  "channel.list": "read", "channel.read": "read", "message.list": "read",
  "message.search": "read", "task.list": "read", "task.read": "read", "approval.list": "read",
  "doc.list": "read", "doc.read": "read",
  "message.post": "chat.write", "thread.reply": "chat.write",
  "channel.create": "structure.write", "channel.member_add": "structure.write",
  "channel.delete": "structure.write", "channel.member_remove": "structure.write",
  "task.create": "task.write", "task.update": "task.write", "task.complete": "task.write",
  "task.checklist": "task.write", "task.delete": "task.write",
  "doc.upload": "doc.write", "ui.present_doc": "ui.present", "doc.delete": "doc.write",
  "message.edit": "chat.write", "message.read_state": "chat.write", "message.delete": "chat.write",
  "channel.update": "structure.write", "channel.member_role": "structure.write", "member.directory": "structure.write", "member.list": "read",
  "sidebar.list": "sidebar.write", "sidebar.update": "sidebar.write", "group.create": "sidebar.write",
  "group.update": "sidebar.write", "group.delete": "sidebar.write",
  "space.list": "read", "space.read": "read", "space.templates": "read", "space.create": "space.write", "space.update": "space.write",
  "space.rollback": "space.write", "space.share": "chat.write", "space.present": "space.write", "approval.status": "read",
};
const MCP_RESOURCE_READ: Record<string, "task" | "doc" | "space"> = {
  "task.list": "task", "task.read": "task", "doc.list": "doc", "doc.read": "doc",
  "space.list": "space", "space.read": "space",
};
export const DEFAULT_SCOPES: Record<PrincipalType, string[]> = {
  human: [...MCP_SCOPES, "ui.present"],
  bot_internal: ["read", "chat.write", "structure.write", "task.write", "doc.write", "space.write", "ui.present"],
  bot_external: ["read", "chat.write"], // companion: talk, never act structurally
};

export function migrateAuthority(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS principals (
      id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('human','bot_internal','bot_external')),
      owner_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS principal_scopes (
      principal_id TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (principal_id, scope)
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL, owner_id TEXT,
      action TEXT NOT NULL, target TEXT, detail TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approval_requests (
      id TEXT PRIMARY KEY, action TEXT NOT NULL, args_json TEXT NOT NULL, args_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL, approver_id TEXT NOT NULL, channel_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','consumed','failed')),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      decided_by TEXT, decided_at INTEGER, consumed_at INTEGER, result_json TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_approver ON approval_requests(approver_id, status, created_at);
    CREATE INDEX IF NOT EXISTS approvals_requester ON approval_requests(requested_by, status, expires_at);
  `);
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM pragma_table_info('approval_requests') WHERE name='mcp'").get())
      db.exec("ALTER TABLE approval_requests ADD COLUMN mcp INTEGER NOT NULL DEFAULT 0");
    db.exec("CREATE TABLE IF NOT EXISTS authority_migrations (name TEXT PRIMARY KEY)");
    if (db.query("INSERT OR IGNORE INTO authority_migrations VALUES ('spaces')").run().changes)
      db.exec(`INSERT OR IGNORE INTO principal_scopes
        SELECT id,'space.write' FROM principals WHERE type='bot_internal'`);
  }).immediate();
}

export const canonical = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
};
export const argsHash = (args: unknown) =>
  createHash("sha256").update(canonical(args)).digest("hex");

export type Decision =
  | { allow: true; tier: Tier; needsApproval: boolean }
  | { allow: false; tier: Tier | null; reason: string };

export function createAuthority(db: Database, opts: { now?: () => number; hub?: EventHub } = {}) {
  migrateAuthority(db);
  const now = opts.now ?? Date.now;
  const audit = (actorId: string, ownerId: string | null, action: string, target?: string, detail?: unknown) =>
    db.query("INSERT INTO audit_logs (actor_id,owner_id,action,target,detail,at) VALUES (?,?,?,?,?,?)")
      .run(actorId, ownerId, action, target ?? null, detail ? JSON.stringify(detail) : null, now());

  const principal = (id: string) =>
    db.query("SELECT id,type,owner_id FROM principals WHERE id=?").get(id) as
      { id: string; type: PrincipalType; owner_id: string | null } | null;

  function ensurePrincipal(id: string, type: PrincipalType, ownerId: string | null = null, scopes?: string[]) {
    return db.transaction(() => {
      const inserted = db.query("INSERT OR IGNORE INTO principals VALUES (?,?,?,?)").run(id, type, ownerId, now());
      if (inserted.changes) for (const s of new Set(scopes ?? DEFAULT_SCOPES[type]))
        db.query("INSERT INTO principal_scopes VALUES (?,?)").run(id, s);
      return principal(id)!;
    })();
  }
  const scopesOf = (id: string): string[] => {
    const rows = db.query("SELECT scope FROM principal_scopes WHERE principal_id=?").all(id) as any[];
    return rows.map((r) => r.scope);
  };
  const isMember = (channelId: string, userId: string) =>
    db.query("SELECT role FROM channel_members WHERE channel_id=? AND user_id=?")
      .get(channelId, userId) as { role: string } | null;

  /** Deny-default check. channelId null = channel-less action (create/list). */
  function authorize(input: {
    actorId: string; action: string; channelId?: string | null;
    requireRole?: ("owner" | "admin")[];
  }): Decision {
    const tier = tierOf(input.action);
    const deny = (reason: string): Decision => {
      audit(input.actorId, principal(input.actorId)?.owner_id ?? null,
        "authority.deny", input.channelId ?? undefined, { action: input.action, reason });
      return { allow: false, tier, reason };
    };
    if (tier === null) return deny(`Unknown action ${input.action}`);
    const p = principal(input.actorId);
    // Humans without a principal row are still humans (pre-slice-3 users).
    const type: PrincipalType = p?.type ?? "human";
    if (!db.query("SELECT id FROM users WHERE id=?").get(input.actorId) ||
        (!p && /^(bot|ext):/.test(input.actorId)))
      return deny("Unknown principal");
    const scope = ACTION_SCOPE[input.action]!;
    if (type === "bot_external" && !COMPANION_ACTIONS.has(input.action))
      return deny("External companion cannot perform internal actions");
    const scopes = p ? scopesOf(input.actorId) : DEFAULT_SCOPES.human;
    if (!scopes.includes(scope)) return deny(`Missing scope ${scope}`);
    if (type !== "human") {
      if (!p?.owner_id || !db.query("SELECT id FROM users WHERE id=?").get(p.owner_id))
        return deny("Bot has no active owner");
      const owner = principal(p.owner_id);
      if (owner && (owner.type !== "human" || !scopesOf(owner.id).includes(scope)))
        return deny(`Owner lacks scope ${scope}`);
    }
    if (input.channelId) {
      const mine = isMember(input.channelId, input.actorId);
      if (!mine) return deny("Not a channel member");
      if (type !== "human") {
        const ownerMember = isMember(input.channelId, p!.owner_id!);
        if (!ownerMember) return deny("Bot owner is not a channel member");
        if (input.requireRole && !input.requireRole.includes(ownerMember.role as "owner" | "admin"))
          return deny(`Owner requires role ${input.requireRole.join("/")}`);
      }
      if (input.requireRole && !input.requireRole.includes(mine.role as "owner" | "admin"))
        return deny(`Requires role ${input.requireRole.join("/")}`);
    }
    return { allow: true, tier, needsApproval: tier === 3 && type !== "human" };
  }

  /** MCP is a separate surface: legacy companion HTTP cannot use these grants. */
  function authorizeMcp(input: { actorId: string; action: string; channelId?: string | null }): Decision {
    const { actorId, action, channelId } = input;
    const tier = tierOf(action);
    const p = principal(actorId);
    const deny = (reason: string): Decision => {
      audit(actorId, p?.owner_id ?? null, "authority.mcp_deny", channelId ?? undefined, { action, reason });
      return { allow: false, tier, reason };
    };
    if (tier === null || action === "ui.present_doc" || action === "approval.list") return deny("Not an MCP action");
    const scope = ACTION_SCOPE[action]!;
    if (p?.type !== "bot_external" || !p.owner_id || !db.query(`SELECT 1 FROM companions c
      JOIN users owner ON owner.id=c.owner_id JOIN users agent ON agent.id=c.id
      WHERE c.id=? AND c.owner_id=? AND c.revoked_at IS NULL AND c.mcp_enabled=1`).get(actorId, p.owner_id))
      return deny("Inactive companion or MCP access not granted");
    const owner = principal(p.owner_id);
    if (owner && owner.type !== "human") return deny("Owner is not human");
    const scopes = scopesOf(actorId);
    if (!scopes.includes(scope)) return deny(`Missing scope ${scope}`);
    const resource = MCP_RESOURCE_READ[action];
    if (resource && !scopes.includes(`${resource}.read`) && !scopes.includes(`${resource}.write`))
      return deny(`Missing scope ${resource}.read`);
    if (tier === 3 && !scopes.includes("destructive.request")) return deny("Missing scope destructive.request");
    if (owner && !scopesOf(owner.id).includes(scope)) return deny(`Owner lacks scope ${scope}`);
    if (channelId) {
      if (!db.query(`SELECT 1 FROM companion_channels a JOIN channels c ON c.id=a.channel_id
        WHERE a.companion_id=? AND a.channel_id=? AND c.kind!='dm'`).get(actorId, channelId) || !isMember(channelId, actorId))
        return deny("Conversation not granted");
      const member = isMember(channelId, p.owner_id);
      if (!member) return deny("Owner is not a member");
      const roles = roleFor(action);
      if (roles && !roles.some((role) => role === member.role)) return deny(`Owner requires role ${roles.join("/")}`);
    }
    return { allow: true, tier, needsApproval: tier === 3 };
  }

  function companionSuggestionDenial(actorId: string, ownerId: string, channelId: string | null) {
    if (!db.query("SELECT 1 FROM companions WHERE id=? AND owner_id=? AND revoked_at IS NULL").get(actorId, ownerId))
      return "Companion no longer active";
    if (!scopesOf(actorId).includes("suggest.write")) return "Missing scope suggest.write";
    if (channelId !== null && !db.query(`SELECT 1 FROM companion_channels a JOIN channels c ON c.id=a.channel_id
        WHERE a.companion_id=? AND a.channel_id=? AND c.kind!='dm'`).get(actorId, channelId))
      return "Channel not in companion allowlist";
    const check = authorize({ actorId, action: "channel.read", channelId });
    return check.allow ? null : check.reason;
  }

  // ---- approvals: exact args, consume-once, 15 min ----
  const APPROVAL_TTL_MS = 15 * 60_000;
  const invalidate = (actorId: string, targetUserId: string) =>
    opts.hub?.invalidate({ type: "approval.changed", actorId, targetUserId });
  const requestApproval = db.transaction((input: {
    action: string; args: Record<string, unknown>; requestedBy: string;
    approverId: string; channelId?: string | null; suggested?: boolean; mcp?: boolean;
  }) => {
    if (tierOf(input.action) === null) throw new Error(`Unknown action ${input.action}`);
    if (!input.suggested && tierOf(input.action) !== 3) throw new Error("Only Tier3 actions need approval");
    const id = crypto.randomUUID();
    const argsJson = canonical(input.args);
    db.query(`INSERT INTO approval_requests
      (id,action,args_json,args_hash,requested_by,approver_id,channel_id,status,created_at,expires_at,mcp)
      VALUES (?,?,?,?,?,?,?,'pending',?,?,?)`)
      .run(id, input.action, argsJson, argsHash(input.args), input.requestedBy,
        input.approverId, input.channelId ?? null, now(), now() + APPROVAL_TTL_MS, +!!input.mcp);
    audit(input.requestedBy, input.approverId, "approval.requested", id,
      { action: input.action, args: input.args });
    invalidate(input.requestedBy, input.approverId);
    return getApproval(id)!;
  }).immediate;
  const approvalSelect = `SELECT a.*, u.name AS requester_name FROM approval_requests a
    LEFT JOIN users u ON u.id=a.requested_by`;
  const getApproval = (id: string) => {
    const r = db.query(`${approvalSelect} WHERE a.id=?`).get(id) as any;
    return r ? approvalRow(r) : null;
  };
  const approvalRow = (r: any) => ({
    id: r.id, action: r.action, args: JSON.parse(r.args_json), argsHash: r.args_hash,
    requestedBy: r.requested_by, requestedByName: r.requester_name, approverId: r.approver_id, channelId: r.channel_id,
    status: r.status as string, createdAt: r.created_at, expiresAt: r.expires_at,
    decidedBy: r.decided_by, decidedAt: r.decided_at, consumedAt: r.consumed_at,
    result: r.result_json ? JSON.parse(r.result_json) : null,
  });
  const listApprovals = db.transaction((approverId: string, status = "pending") => {
    // Lazy-expire so cards never show stale pending.
    const expired = db.query("UPDATE approval_requests SET status='expired' WHERE status='pending' AND approver_id=? AND expires_at<=?")
      .run(approverId, now());
    if (expired.changes) invalidate(approverId, approverId);
    return (db.query(`${approvalSelect} WHERE approver_id=?
      ${status === "history" ? "AND status!='pending'" : "AND status=?"}
      ORDER BY a.created_at DESC LIMIT 100`).all(approverId, ...(status === "history" ? [] : [status])) as any[]).map(approvalRow);
  }).immediate;
  /** Approve + execute stored exact args, consuming the approval once.
   * execute receives parsed stored args only — caller args are never trusted. */
  const approve = db.transaction((id: string, approverId: string,
    execute: (action: string, args: Record<string, unknown>, actorId: string, mcpRequester?: string) => unknown) => {
    const r = db.query("SELECT * FROM approval_requests WHERE id=?").get(id) as any;
    if (!r) return { error: "Approval not found", status: 404 };
    if (r.approver_id !== approverId) {
      audit(approverId, r.approver_id, "approval.wrong_approver", id);
      return { error: "Not the approver", status: 403 };
    }
    if (r.status !== "pending") return { error: `Approval already ${r.status}`, status: 409 };
    if (now() >= r.expires_at) {
      db.query("UPDATE approval_requests SET status='expired' WHERE id=? AND status='pending'").run(id);
      audit(approverId, r.approver_id, "approval.expired", id);
      invalidate(approverId, approverId);
      return { error: "Approval expired", status: 410 };
    }
    const args = JSON.parse(r.args_json);
    if (argsHash(args) !== r.args_hash) return { error: "Approval args tampered", status: 409 };
    const requester = principal(r.requested_by);
    const denied = (reason: string) => {
      db.query("UPDATE approval_requests SET status='failed',decided_by=?,decided_at=?,result_json=? WHERE id=?")
        .run(approverId, now(), JSON.stringify({ error: reason }), id);
      audit(r.requested_by, approverId, "approval.denied", id, { action: r.action, reason });
      invalidate(approverId, approverId);
      return { error: reason, status: 403 };
    };
    const approver = principal(approverId);
    if (!requester || requester.owner_id !== approverId || (approver && approver.type !== "human"))
      return denied("Requester no longer belongs to the approver");
    let channelId = r.action === "channel.create" ? null : args.channelId ?? null;
    if (r.action === "task.delete") {
      const task = typeof args.taskId === "string"
        ? db.query("SELECT channel_id FROM tasks WHERE id=?").get(args.taskId) as { channel_id: string | null } | null
        : null;
      if (!task) return denied("Task no longer exists");
      channelId = task.channel_id;
    }
    if (channelId !== r.channel_id || (channelId !== null && (typeof channelId !== "string" || !channelId)) ||
        (r.action === "channel.delete" && channelId === null))
      return denied("Approval target no longer matches");
    const requireRole = roleFor(r.action);
    let actorId = requester.id;
    if (r.mcp) {
      if (requester.type !== "bot_external" || tierOf(r.action) !== 3 || (channelId === null && r.action !== "group.delete"))
        return denied("Invalid MCP approval target");
      const check = authorizeMcp({ actorId, action: r.action, channelId });
      if (!check.allow) return denied(check.reason);
      actorId = approverId;
    } else if (requester.type === "bot_internal" && tierOf(r.action) === 3) {
      if (db.query("SELECT 1 FROM bot_settings WHERE key IN ('kill:global',?) AND value='1'").get(`kill:${requester.id}`))
        return denied("Bot is stopped");
      const check = authorize({ actorId, action: r.action, channelId, requireRole });
      if (!check.allow) return denied(check.reason);
    } else if (requester.type === "bot_external" && COMPANION_SUGGESTIONS.has(r.action)) {
      if (r.action === "task.create" && channelId === null) return denied("Companion task needs an allowed channel");
      const reason = companionSuggestionDenial(requester.id, approverId, channelId);
      if (reason) return denied(reason);
      actorId = approverId;
    } else return denied("Requester cannot execute this approval");
    const check = authorize({ actorId: approverId, action: r.action, channelId, requireRole });
    if (!check.allow) return denied(check.reason);
    const claimed = db.query(`UPDATE approval_requests
      SET status='consumed', decided_by=?, decided_at=?, consumed_at=?
      WHERE id=? AND status='pending' AND expires_at>?`)
      .run(approverId, now(), now(), id, now());
    if (!claimed.changes) return { error: "Approval expired", status: 410 };
    invalidate(approverId, approverId);
    try {
      return db.transaction(() => {
        const result = execute(r.action, args, actorId, r.mcp ? requester.id : undefined);
        db.query("UPDATE approval_requests SET result_json=? WHERE id=?")
          .run(JSON.stringify(result ?? null), id);
        audit(r.requested_by, approverId, "approval.consumed", id, { action: r.action, args, result });
        return { approval: getApproval(id)!, result };
      })();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      db.query("UPDATE approval_requests SET status='failed', result_json=? WHERE id=?")
        .run(JSON.stringify({ error: reason }), id);
      audit(r.requested_by, approverId, "approval.failed", id, { action: r.action, reason });
      return { error: reason, status: 422 };
    }
  }).immediate;
  const reject = db.transaction((id: string, approverId: string) => {
    const r = db.query("SELECT * FROM approval_requests WHERE id=?").get(id) as any;
    if (!r) return { error: "Approval not found", status: 404 };
    if (r.approver_id !== approverId) return { error: "Not the approver", status: 403 };
    if (r.status !== "pending") return { error: `Approval already ${r.status}`, status: 409 };
    if (now() >= r.expires_at) {
      db.query("UPDATE approval_requests SET status='expired' WHERE id=?").run(id);
      invalidate(approverId, approverId);
      return { error: "Approval expired", status: 410 };
    }
    db.query("UPDATE approval_requests SET status='rejected',decided_by=?,decided_at=? WHERE id=? AND status='pending'")
      .run(approverId, now(), id);
    audit(r.requested_by, approverId, "approval.rejected", id, { action: r.action });
    invalidate(approverId, approverId);
    return { approval: getApproval(id)! };
  }).immediate;

  return { authorize, authorizeMcp, companionSuggestionDenial, ensurePrincipal, principal, scopesOf, audit,
    requestApproval, getApproval, listApprovals, approve, reject, APPROVAL_TTL_MS };
}
export type Authority = ReturnType<typeof createAuthority>;
