# Simpul

Team chat + workgroups + personal AI bot. Slack/Bitrix-like, agent-first.

Every user has a personal bot inside the app (Luna by default, or bring your own key/model). Only the internal bot can do internal actions: create threads/channels, bring you to a page, present a document to front, create tasks/events/spaces. External bots (Dot, Muse, your own) join as companions only: chat and reply, no UI control.

Scope: channels, workgroups, DMs, threads, mentions, tasks, events, document upload + internal viewer, simple HTML spaces from templates. No CRM.

Built dogfooding [Lugas](https://github.com/ther12k/lugas) latest dev (Bun). Eden Treaty is the typed-client DX reference.

Status: slice 0b passkey auth (stacked on 0a). See [PRD.md](PRD.md), issue #2.

## Run
```sh
bun install
bun run build:client
bun run dev        # http://localhost:3000
bun run typecheck && bun test
```
Lugas pinned git dependency `de6e6529150ff21b3562cf881ce79a76048018c1`; friction in [lugas-feedback-ledger.md](lugas-feedback-ledger.md). SQLite WAL at `data/simpul.db` (`SIMPUL_DB` override).

## Auth (slice 0b)
Passkey register/login (Lugas passkey + session + CSRF), SQLite-persistent
users/credentials/sessions/challenges. First registered user = admin
(bootstrap); after that registration needs `SIMPUL_INVITE_CODE` or an
existing session (add another passkey). Session cookie httpOnly,
SameSite=Lax, 7d absolute / 24h idle (`SIMPUL_SESSION_MAX_AGE_SECONDS`,
`SIMPUL_SESSION_IDLE_SECONDS`); `__Host-session` Secure on https,
`simpul-session` on local http. Set `SIMPUL_ORIGIN` to the exact public
origin (passkey RP + CSRF trusted origin), e.g. `https://simpul.example`
or `http://localhost:3000` for dev — port must match what the browser uses.

Recovery: add a second passkey while logged in (recommended). If all
passkeys are lost, the server operator with DB access can reset identity:
stop the server, `sqlite3 data/simpul.db "DELETE FROM passkey_credentials
WHERE user_id='<id>'; DELETE FROM sessions;"`, set `SIMPUL_INVITE_CODE`,
restart, re-register as member, then promote:
`UPDATE users SET role='admin' WHERE id='<new-id>';` — or, if the sole
admin is lost and no data must be kept, delete the `users` row too and
bootstrap again. No email/password recovery by design in phase 1.

## Attach your bot (slice 5)
- Internal bot: Luna CCS default, or BYOK OpenAI-compatible endpoint+key
  (`POST /api/bot/config/test` then `/byok`; test-before-save, SSRF guard).
  Keys AES-256-GCM encrypted; set `SIMPUL_MASTER_KEY` (base64/hex 32 bytes)
  in server env only. `SIMPUL_BYOK_ALLOWLIST=host` allows a local endpoint.
- External companion: `POST /api/bot/companions` (token shown once), then
  `Authorization: Bearer <token>` on `/api/companion/action`. Read/post
  allowed channels only; internal actions 403; `suggest.*` needs owner approval.

## Runbook (slice 6)
- Run: `bun install && bun run build:client && bun run dev` (env: SIMPUL_DB, SIMPUL_FILES_DIR, SIMPUL_LUNA_*)
- Backup: `bun run scripts/backup.ts [out-dir]` — VACUUM INTO snapshot + files + manifest sha256
- Restore: `bun run scripts/restore.ts <backup-dir>` — hash-verified, refuses corrupt backup; stop server first
- Retention: `purgeOld(db, days)` stream/audit/challenges; `deleteChannelData` / `deleteUserData` in src/retention.ts
- E2E acceptance: `bun test tests/e2e.test.ts` passkey→channel→bot task→doc present→approval + backup drill
