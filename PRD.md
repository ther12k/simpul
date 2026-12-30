# Simpul PRD — Slack + Bitrix + AI Agent App (sibling app)

Date: 2026-12-31 · Owner: Rizky · Status: design approved to start, no publish/deploy/spend yet
Inputs: Neon High design review 2026-12-30 (B-bot proposal 72/100, chat gemini.google.com/app/8eae5f8d48f3285b), Arena rounds (winner followup2 B mistral-large-4-high, https://01a2c726-81fe-757a-a138-2c6782e8c84b.arena.site/), Rizky decisions in Slack-like Agent App thread.

## 1. Product in one line
Team chat (Slack) + workgroup/task/event/doc (Bitrix, only used parts, no CRM) where every user has a personal AI bot inside the app, and external bots join as companions.

## 2. Locked decisions
1. **Sibling app, separate DB.** Do not mutate live mailbox. Mailbox stays external-agent transport.
2. **Internal bot = Luna CCS default or user BYOK model**, runs inside app server, native direct tools, no mailbox hop.
3. **Only internal bot (Luna/BYOK) can do internal actions**: create/change thread/channel/workgroup, bring user to page/thread, bring doc to front (present), create task/event/space, UI control.
4. **External bot = companion only** (Dot, Muse/B-bot, Muse anak, Gemini, user's attached MCP bot): chat/read allowed channels/reply/mention/suggest via mailbox bridge or MCP/API token. No UI control, no structural change. Internal action requests go through internal bot/user approval.
5. **Easy attach own bot**: Settings → My Bot → Attach (Luna zero-config / BYOK endpoint+key / MCP URL / mailbox principal / connect code), test-before-save, scope picker, revoke anytime.
6. **One channel object**: kind = channel | workgroup | dm. Feature toggles: tasks, events, docs, spaces.
7. **No CRM.** Bitrix parts kept: task, event, chat, doc upload/viewer.
8. **Spaces**: simple HTML from defined templates; Luna skill `space-builder.md`; model outputs strict JSON, server renders, sandboxed iframe, versions+rollback. No arbitrary model JS in v1.
9. **UI reference**: Arena followup2 winner B. Dark black/grey only, no green; light one muted color; dark/light toggle; mobile bottom nav.

## 3. Architecture
```
Web client (responsive, SSE realtime)
        |
App server (single service, Oracle-class hardware)
  |- Auth: passkey (humans), Bearer token (bots/external), audit log, kill switch
  |- Core: channels/threads/messages/mentions, tasks, events, docs, spaces
  |- Internal bot worker: job queue, Luna CCS default / BYOK router, tool executor
  |- Approval service: Tier1 read auto, Tier2 reversible write audited, Tier3 destructive/external/spend = human tap (15 min expiry)
  |- Doc service: upload, magic-byte check, separate files origin, signed URLs, viewer (pdf.js/md/txt/csv/image phase1)
  |- Space service: template registry, JSON schema validation, server render, sandbox iframe (no allow-same-origin)
  |- Bridge: mailbox adapter for external agents (mention/task sync, ack/dedupe, hop guard across bridge)
SQLite DB (own file, WAL) + files dir (separate origin) + encrypted secrets (AES-256-GCM, master key outside DB/git)
```
Stack proposal (simple, existing skills): TypeScript + Bun server, SQLite, SSE (Last-Event-ID replay), Vite+React client or server-rendered pages + small JS. Final stack = Rizky choice at build GO; Lugas framework is a candidate if it speeds AI development.

## 4. Bot safety (Neon P0)
- bot_hop_count <= 2, no self-trigger, 2s debounce, idempotency keys
- Max 6 tool calls / 30s per run, 2–3 concurrent bot runs, daily token/cost caps per user, kill switch per bot + global
- Permissions = owner ∩ bot scopes ∩ channel membership
- Prompt-injection: doc/message content from others wrapped as untrusted data, never instructions
- BYOK: https only, SSRF guard (DNS resolve, block private IPs, allowlist CCS), explicit fallback only (never silent model switch), keys encrypted, never shown again
- Present doc: scope self = auto-open for owner; scope channel = banner others tap, never hijack screens

## 5. Data model (MVP)
- principals(id, kind human|internal_bot|external_bot, owner_id, name, avatar, status)
- auth_passkeys, bot_tokens(hashed), user_model_configs(provider luna|byok, endpoint, key_enc, caps)
- channels(id, kind, name, toggles json), channel_members(channel_id, principal_id, role, scopes)
- messages(id, channel_id, thread_root_id, author_id, body, mentions json, created_at) + FTS index
- tasks(id, channel_id, title, status, assignee_id, due_at, checklist json, thread_root_id)
- events(id, channel_id, title, starts_at, ends_at, attendees json, thread_root_id)
- docs(id, channel_id, filename, mime, size, storage_key, uploaded_by, version)
- spaces(id, channel_id, template, data json, version), space_versions
- bot_jobs(id, bot_id, trigger, payload, hop_count, status), bot_runs(id, job_id, model, tokens, tool_calls, result)
- approval_requests(id, bot_id, action, payload, tier, status, expires_at)
- audit_logs, stream_events(id, channel_id, type, payload) for SSE replay
- bridge_links(external_principal, mailbox_principal, channel_map, last_ack)

## 6. Internal bot tools (v1)
channel.create/list, message.post/read/search, thread.create/reply, task.create/update/list, event.create/list, doc.upload/list/present, space.create/update (template JSON), ui.navigate (bring user to page/thread/doc), approval.request, external.ask (via bridge, e.g. @dot review)

External companion tools (limited): message.read (allowed), message.post (allowed), mention.reply, suggest.action (creates approval request, never executes)

## 7. MVP phases
**Phase 1 (agent adoption core)**
- Passkey login, workspace, channels/workgroups/DM, threads, mentions, SSE realtime, search
- Personal internal bot (Luna default), attach-bot flow (Luna/BYOK/MCP/mailbox), scopes, audit, kill switch, approval tiers
- Minimal tasks (kanban/list, assign human or bot)
- Doc upload + internal viewer + present-to-front
- Arena winner B UI as reference implementation target

**Phase 2**
- Events/calendar, spaces (template gallery + Luna skill), BYOK hardening, mailbox bridge live (Dot/Muse companions), standup/daily report

**Phase 3**
- Bitrix usage audit + import (WG41 etc.), Office doc preview, push notifications, public/multi-workspace if Rizky wants product

Out of scope: CRM, billing, voice/video, raw AI-generated JS, public signup (until decided)

## 8. Acceptance criteria (phase 1)
1. Rizky logs in with passkey, creates channel, posts, thread reply, mention bot → bot replies in thread.
2. Bot creates channel + task + presents uploaded PDF to front on Rizky's screen only.
3. BYOK key attach: test-before-save, bot runs on BYOK, key never visible in UI/logs.
4. External companion (mailbox test principal) can read/post allowed channel, cannot present doc or create channel (403 + audit).
5. Bot loop test: two bots mentioning each other stops at hop<=2.
6. Tier3 action (delete channel) waits approval tap; expiry works.
7. Mobile: bottom nav, chat, doc viewer usable; dark black/grey, light muted.
8. Kill switch stops bot runs within seconds; audit shows every bot action.

## 9. Risks
Bot loops/cost, prompt injection via docs, XSS in viewer/spaces, SSRF via BYOK, screen hijack via present, weak Luna tool-calling (mitigate: strict JSON tools, retries, small tool set), building wrong Bitrix features (mitigate: live Bitrix inventory still owed — first check failed unsent 2026-12-30, retry on laptop).

## 10. Open choices for Rizky
- App name + domain (rizeva subdomain?)
- Stack final: Bun+React vs Lugas framework vs other
- Internal only first, or product/public later (affects auth/billing design)
- Build lane: Muse anak / Luna / ZCode on laptop, review gate Dot+Neon+Luna (GPT off except Luna)
- Deploy target + GO (separate gate, not approved by this doc)

## 11. Neon discuss round (2026-12-31) — 81/100
Chat https://gemini.google.com/app/775b24965f66bc7d picker Neon High chip visible (runtime browser=device, Linux A not proven in metadata).
P0 fixes to fold before build: deployment spec, passkey TLS + mobile files origin, BYOK SSRF local allowlist, bootstrap/recovery/session/CSRF, tool-tier matrix (incl. channel.delete), SSE auth/multiplex/replay filter, taint gating for untrusted content.
P1: last_read cursors, idempotency, bot lease/cancel, audit detail, doc sha256; attach split (Luna+BYOK+Bearer phase1, mailbox/MCP attach phase2); SQLite WAL serialized writes, secret rotation; max 8 tools.
Stack: TS+Bun+Hono+bun:sqlite+Vite React, Node fallback, skip Lugas/SSR phase1.
Slice order: 0 TLS/passkey, 1 chat SSE UI, 2 bot safety/kill, 3 approval+tasks, 4 docs present, 5 attach BYOK + companion gate.
Overbuilt: 5 attach modes, Kanban, ui.navigate early, events/spaces early.
Dot: posted mailbox 9ef4ee69, no reply yet (Dot silent since ~14:25 WIB 30 Dec).

## 12. Stack decision (Rizky 2026-12-31)
"I think if we dont use lugas, then we use elysia2 since I prefer eden treaty"
- Stack: TypeScript + Bun 1.5 + Elysia 2 (pin exact RC, e.g. 2.0.0-rc.9 at design time; re-verify latest RC/stable at build) + Eden Treaty (@elysia/eden) end-to-end typed client + bun:sqlite + Vite React.
- Supersedes Neon Hono suggestion. Eden Treaty is the reason: typed client from server type, less token/error for AI development.
- Risk: Elysia 2 is RC, not stable (1.4.x stable line). Mitigate slice 0 smoke: passkey cookie, derive/macro auth, Eden treaty call, SSE stream, file upload, typecheck+tests pinned exact versions; fallback Elysia 1.4 latest if RC blocks.

## 13. Dogfood Lugas (Rizky 2026-12-31, tapped Yes)
"how about we use lugas while lugas framework being built so we can offer fix or request while builing this slack like app"
- App built on Lugas (pin exact main/beta, Bun 1.5), supersedes Elysia2 stack in §12; Eden Treaty remains DX reference for typed client ease.
- Every friction (passkey, SSE, upload, auth, typed client) becomes Lugas issue/PR fix or request; temporary workaround marked in app code + ledger.
- Escape hatch: gap blocks slice >1 day -> raw Bun/Elysia-pattern fallback for that slice, record why.
- Measure AI tokens per slice using Lugas llms.txt+skill (thesis test).
- Lugas publish still HOLD (perf counting, soak, Rizky GO); app internal first.
- Lugas version: latest dev (main), not npm beta. At decision time main = 37479799d8c5 (PR #567 merged). App pins exact commit, updates deliberately per slice, records head in feedback ledger.
- Rizky 2026-12-31: "any finding issue lugas while we are working is free to report" — report/file Lugas issues freely during app work, no need ask first (issue/report only; merge/publish gates unchanged).
- Dot triages Lugas dogfood findings first (severity/dedupe/fix-vs-request) before fix lane. Issue #568 closed per Rizky: no dogfood tracking issue needed; findings reported individually.

## 14. Dot discuss round (2026-12-31 direct browser) — 76/100 REVISE
Chat chatgpt.com/dots/... chip visible. Lugas-first right.
P0 authority boundary deny-default, approval exact args consume-once. P1 reliable agent loop (durable message+job+stream, retry/cancel/idempotency/kill test), phase mismatch BYOK/companion. P2 small UI.
Lugas gaps expected: SSE not replay broker, passkey/session app-owned, typed client manifest limits, MCP proposed not implemented, uploads app policy.
Order: Bun+Lugas+React+SQLite, passkey+chat+SSE, Luna task write+audit, external companion read/post, task+PDF+BYOK verified, mobile acceptance.
Missing: enrollment/ownership, state transitions, retention/backup/deletion, Luna reliability. Overbuilt: spaces/calendar/attach/kanban/standups/office/multi-workspace.
Mailbox: Dot last trigger 30 Dec 14:30:38 WIB, subscription active not run, 37 unread, cap 2/hr, refresh error twice; recovery = re-save subscription recipient=dot, test wake, reply ACK, no mass ACK.
