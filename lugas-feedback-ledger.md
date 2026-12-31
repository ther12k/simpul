# Lugas feedback ledger (Simpul dogfood)

Pinned Lugas: `fde54d6303853479cc5f5a28da2383538c5a8b32` (PR #593 passkey client helpers).
Rule: real issues only, free to report, Dot triages first. Workarounds marked here.

| Date | Slice | Friction | Severity | Workaround | Lugas issue |
|---|---|---|---|---|---|
| 2026-12-31 | 0a | Git dependency types broken: exports `types` -> `dist/*.d.ts`, dist not in git, no prepare build. Runtime OK via `bun` condition -> src. `tsc` TS2307 cannot find module 'lugas'. | medium (blocks typecheck for git-dep consumers) | tsconfig `paths`: lugas -> node_modules/lugas/src/index.ts, lugas/client -> src/client/index.ts | ther12k/lugas#583 |
| 2026-12-31 | 0a | Chat example imports internal paths (`../../src/core/...`) not public `lugas` exports; copying it verbatim into an external app fails. Public exports do cover defineApp/route/json/sse/form/passkey/session/csrf (verified src/index.ts). | low (docs/example) | Import from `lugas` / `lugas/client` in Simpul | not filed (covered by #583 discussion; file if Dot asks) |
| 2026-12-31 | 0a | routeTree descriptor must be hand-listed per route (known #524 routes declared twice). Typed client works well once listed. | low | Hand descriptor in src/client/api.ts | existing ther12k/lugas#524 |

| 2026-12-31 | 0b | Passkey verify takes client-supplied `expectedChallenge` and chat example trusts body `userId` at register/verify; ceremony is not bound server-side to the pending user/mode, so a copied app can be tricked into binding a credential to the wrong account. | medium (security footgun) | Simpul stores `pending_registrations` (challenge->user/mode/role, 5m expiry) and revalidates session/bootstrap inside transaction | ther12k/lugas#586 (Dot triages) |
| 2026-12-31 | 0b | No browser client helper for WebAuthn options/response JSON<->ArrayBuffer (base64url) conversion; every app hand-rolls it (Simpul client + test authenticator). | low (DX) | Hand-rolled b64url in src/client/main.tsx | not filed separately; mention in challenge-binding issue |
| 2026-12-31 | 0b | Session/passkey/challenge stores are app-owned interfaces (by design); SQLite implementations with consume/touch/take were straightforward. `ctx.session` typed through guard. | positive | SQLite stores in src/auth.ts | - |

Positive: passkey register/login/logout/expiry/CSRF all worked first try with virtual authenticator; SSE `sse()` + Last-Event-ID pattern, `form()` upload, routeTree typed echo, and Bun.build React client all worked first try. Smoke 5/5.

| 2026-12-31 | 1a | Query/params zod schemas (`z.coerce`) worked first try for search/list/thread routes; typed client routeTree hand-list grows per route (existing #524). FTS5/mentions/idempotency app-owned SQLite, no Lugas gap. | positive/low | Hand descriptor in src/client/api.ts | existing ther12k/lugas#524 |
| 2026-12-31 | 1b | `sse()` writer + cleanup return and `subscribeSse` client (reconnect/Last-Event-ID/heartbeat watchdog) worked first try for durable replay + live fan-out. App-owned: stream_events table, membership filter, hub. | positive | src/events.ts | - |
| 2026-12-31 | pin | Updated pin `83a95775` -> `de6e6529150ff21b3562cf881ce79a76048018c1`: #583 RESOLVED (bun condition types->src; tsconfig `paths` workaround removed, `customConditions:["bun"]` + Bun.build `conditions:["bun"]` for browser target). #586 RESOLVED (CeremonyBinding in ChallengeStore put/take, verify returns bound userId; Simpul persists binding in auth_challenges + asserts match). | resolved | - | ther12k/lugas#583, #586 |
| 2026-12-31 | pin | Updated pin `de6e6529` -> `fde54d63`: passkey client helpers adopted (`passkeyRegistration/AuthenticationOptions+Response` from `lugas/client`), hand-rolled b64url in client removed. 0b DX friction resolved. | resolved | - | ther12k/lugas#593 |
