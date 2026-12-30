# Lugas feedback ledger (Simpul dogfood)

Pinned Lugas: `83a95775aa4c28bc12afee60fa396ed34f1830e8` (PR #581 chat dogfood merged: passkey/session/SSE/upload).
Rule: real issues only, free to report, Dot triages first. Workarounds marked here.

| Date | Slice | Friction | Severity | Workaround | Lugas issue |
|---|---|---|---|---|---|
| 2026-12-31 | 0a | Git dependency types broken: exports `types` -> `dist/*.d.ts`, dist not in git, no prepare build. Runtime OK via `bun` condition -> src. `tsc` TS2307 cannot find module 'lugas'. | medium (blocks typecheck for git-dep consumers) | tsconfig `paths`: lugas -> node_modules/lugas/src/index.ts, lugas/client -> src/client/index.ts | ther12k/lugas#583 |
| 2026-12-31 | 0a | Chat example imports internal paths (`../../src/core/...`) not public `lugas` exports; copying it verbatim into an external app fails. Public exports do cover defineApp/route/json/sse/form/passkey/session/csrf (verified src/index.ts). | low (docs/example) | Import from `lugas` / `lugas/client` in Simpul | not filed (covered by #583 discussion; file if Dot asks) |
| 2026-12-31 | 0a | routeTree descriptor must be hand-listed per route (known #524 routes declared twice). Typed client works well once listed. | low | Hand descriptor in src/client/api.ts | existing ther12k/lugas#524 |

Positive: SSE `sse()` + Last-Event-ID pattern, `form()` upload, routeTree typed echo, and Bun.build React client all worked first try. Smoke 5/5.
