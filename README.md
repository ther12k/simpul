# Simpul

Team chat + workgroups + personal AI bot. Slack/Bitrix-like, agent-first.

Every user has a personal bot inside the app (Luna by default, or bring your own key/model). Only the internal bot can do internal actions: create threads/channels, bring you to a page, present a document to front, create tasks/events/spaces. External bots (Dot, Muse, your own) join as companions only: chat and reply, no UI control.

Scope: channels, workgroups, DMs, threads, mentions, tasks, events, document upload + internal viewer, simple HTML spaces from templates. No CRM.

Built dogfooding [Lugas](https://github.com/ther12k/lugas) latest dev (Bun). Eden Treaty is the typed-client DX reference.

Status: design/PRD phase. See [PRD.md](PRD.md).
