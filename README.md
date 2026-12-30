# Simpul

Team chat + workgroups + personal AI bot. Slack/Bitrix-like, agent-first.

Every user has a personal bot inside the app (Luna by default, or bring your own key/model). Only the internal bot can do internal actions: create threads/channels, bring you to a page, present a document to front, create tasks/events/spaces. External bots (Dot, Muse, your own) join as companions only: chat and reply, no UI control.

Scope: channels, workgroups, DMs, threads, mentions, tasks, events, document upload + internal viewer, simple HTML spaces from templates. No CRM.

Built dogfooding [Lugas](https://github.com/ther12k/lugas) latest dev (Bun). Eden Treaty is the typed-client DX reference.

Status: slice 0a bootstrap. See [PRD.md](PRD.md), issue #1.

## Run (slice 0a)
```sh
bun install
bun run build:client
bun run dev        # http://localhost:3000
bun run typecheck && bun test
```
Lugas pinned git dependency `83a95775aa4c28bc12afee60fa396ed34f1830e8`; friction in [lugas-feedback-ledger.md](lugas-feedback-ledger.md). SQLite WAL at `data/simpul.db` (`SIMPUL_DB` override).
