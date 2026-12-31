# Simpul

Team chat + workgroups + personal AI bot. Slack/Bitrix-like, agent-first.

Every user has a personal bot inside the app (Luna by default, or bring your own key/model). Only the internal bot can do internal actions: create threads/channels, bring you to a page, present a document to front, create tasks/events/spaces. External bots (Dot, Muse, your own) join as companions only: chat and reply, no UI control.

Scope: channels, workgroups, DMs, threads, mentions, tasks, events, document upload + internal viewer, simple HTML spaces from templates. No CRM.

Built dogfooding [Lugas](https://github.com/ther12k/lugas) latest dev (Bun). Eden Treaty is the typed-client DX reference.

Status: slice 8 workspace and agent integrity. See [PRD.md](PRD.md).

## Run
```sh
bun install
bun run build:client
bun run dev        # http://localhost:3000
bun run smoke      # asserts health and that anonymous uploads are denied
bun run typecheck && bun test
```
The dev server binds numeric loopback only: `127.0.0.1` by default, or
`HOST=::1` for IPv6. Set `SIMPUL_SMOKE_COOKIE` to a local session cookie
in the environment to include the authenticated upload check. The smoke
command exits nonzero on any failed assertion.

Lugas pinned git dependency `fde54d6303853479cc5f5a28da2383538c5a8b32`; friction in [lugas-feedback-ledger.md](lugas-feedback-ledger.md). SQLite WAL at `data/simpul.db` (`SIMPUL_DB` override).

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

## My Bot
- Internal bot: Luna CCS default, or BYOK with a tested HTTPS OpenAI-compatible endpoint
  (`POST /api/bot/config/test` then `/byok`; test-before-save, SSRF guard).
  Keys AES-256-GCM encrypted; set `SIMPUL_MASTER_KEY` (base64/hex 32 bytes)
  in server env only. `SIMPUL_BYOK_ALLOWLIST=host` explicitly allows local
  addresses for that HTTPS host. Test and runtime both validate and pin DNS
  results; redirects and implicit fallback to Luna are disabled.
- External companion: `POST /api/bot/companions` (token shown once), then
  `Authorization: Bearer <token>` on `/api/companion/action`. Read/post
  selected channels only while the owner remains a member. Internal actions
  return 403; channel and task creation suggestions require owner approval.
- Only messages authored by the bot's owner can instruct tools. Messages
  from others and tool-read data can inform a reply but cannot authorize
  further tool use. Approval rechecks scope, membership, roles, and the bot's
  kill switch before executing the stored arguments.
- The worker polls SQLite for due jobs. Mentions in the same conversation
  debounce for two seconds; at most three runs compete for durable leases,
  with one run per bot. Expired leases retry only before a write starts.
  Jobs interrupted after a write are audited and not automatically replayed.
- Each Luna or BYOK run shares its owner's UTC daily budget, including every
  model call after a tool result. Set `SIMPUL_BOT_DAILY_TOKEN_CAP` (default
  1,000,000 tokens), `SIMPUL_BOT_DAILY_COST_MICROS` (default 10,000,000
  micro-USD, or $10), and `SIMPUL_BOT_MAX_OUTPUT_TOKENS` (default 1,024 per
  call). `SIMPUL_BOT_DAILY_CAP` still limits jobs separately.
- Budget costs use operator-configured rates, not provider billing:
  `SIMPUL_BOT_INPUT_MICROS_PER_K` and `SIMPUL_BOT_OUTPUT_MICROS_PER_K`
  default to 5,000 and 20,000 micro-USD per 1,000 tokens. Set both rates
  at or above the most expensive enabled model, including BYOK. Calls without
  reliable usage, including timeouts, keep their conservative reservation.
- Document tools send metadata and taint-wrapped text, never signed viewer
  links. Signed links pasted into a prompt or document are removed before a
  model call.

## Runbook
- Run: `bun install && bun run build:client && bun run dev` (env: SIMPUL_DB, SIMPUL_FILES_DIR, SIMPUL_LUNA_*)
- Backup: stop the server for a stable file set, then run `bun run scripts/backup.ts [out-dir]`.
  Use a new output directory. The snapshot includes referenced files and a SHA-256 manifest.
- Restore: with the server stopped, set `SIMPUL_DB` and `SIMPUL_FILES_DIR` to the intended targets
  and run `bun run scripts/restore.ts <backup-dir>`. Restore verifies the staged SQLite snapshot
  and document bytes before replacing either target, and rolls back failed swaps. Do not start
  the server during the swap. After an interrupted process or host failure, rerun restore
  against the verified backup before starting the server.
- Restore drill: `bun test tests/e2e.test.ts` opens a restored app on an isolated DB and file
  directory, then retrieves a fresh signed URL and checks the document's served bytes.
  For a manual drill, use disposable targets and confirm a signed-in member can open a restored
  document. Restore any separately managed secrets, such as `SIMPUL_MASTER_KEY`, via the operator's secret store.
- Retention: `purgeOld(db, days)` prunes stream/audit history and expired auth artifacts.
  `deleteChannelData` and `deleteUserData` live in `src/retention.ts`. Account deletion removes
  sessions, passkeys, agent credentials, and private content; shared threads keep anonymized
  placeholders. Failed file cleanup is reported and retained in `file_deletions` for retry.
- Browser acceptance: `bunx playwright install chromium`, then `bun run test:browser`.
