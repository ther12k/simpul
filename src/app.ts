import { defineApp, form, json, problem, route, sse } from "lugas";
import { z } from "zod";
import { journalMode, openDb, recordSmoke } from "./db";

export const LUGAS_PIN = "83a95775aa4c28bc12afee60fa396ed34f1830e8";

const db = openDb();

const indexHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Simpul</title></head>
<body><div id="root">Simpul loading…</div>
<script type="module" src="/assets/main.js"></script></body></html>`;

export const app = defineApp({
  routes: {
    "/": route({
      handler: () =>
        new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } }),
    }),
    "/assets/main.js": route({
      handler: async () => {
        const file = Bun.file("public/assets/main.js");
        if (!(await file.exists())) return problem(404, { title: "Client not built; run bun run build:client", status: 404 });
        return new Response(file, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      },
    }),
    "/health": route({
      handler: () => json(200, { ok: true, app: "simpul", lugas: LUGAS_PIN, journalMode: journalMode(db) }),
    }),
    "/api/echo/:id": {
      GET: route({
        params: z.object({ id: z.string().min(1) }),
        handler: ({ params }) => json(200, { id: params.id, echo: true }),
      }),
    },
    "/api/echo": {
      POST: route({
        body: z.object({ text: z.string().min(1).max(500) }),
        handler: (ctx) => {
          const text = (ctx.body as { text: string }).text;
          const id = recordSmoke(db, "echo", { text });
          return json(201, { id, text });
        },
      }),
    },
    "/api/events": {
      GET: route({
        handler: (ctx) => {
          const msg = new URL(ctx.request.url).searchParams.get("msg") ?? "halo";
          const lastEventId = Number(ctx.request.headers.get("last-event-id") ?? 0);
          return sse({
            heartbeatMs: 15_000,
            start: (writer) => {
              writer.retry(3000);
              if (lastEventId < 1) writer.send({ id: "1", event: "echo", data: { msg } });
              writer.send({ event: "ready", data: { ok: true } });
            },
          });
        },
      }),
    },
    "/api/upload": {
      POST: route({
        budget: 6 * 1024 * 1024,
        body: form({ maxFiles: 1, maxFileSize: 5 * 1024 * 1024 }),
        handler: async (ctx) => {
          const file = Object.values(ctx.body.files)[0];
          if (!file) return problem(422, { title: "file required", status: 422 });
          const bytes = new Uint8Array(await file.arrayBuffer());
          const digest = await crypto.subtle.digest("SHA-256", bytes as never);
          const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
          const id = recordSmoke(db, "upload", { name: file.name, size: file.size, sha256 });
          return json(201, { id, name: file.name, size: file.size, type: file.type, sha256 });
        },
      }),
    },
  },
});

export type SimpulApp = typeof app;
export default app;
