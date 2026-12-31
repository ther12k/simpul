import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "simpul-browser-"));
process.env.SIMPUL_FILES_DIR = dir;
process.env.SIMPUL_INVITE_CODE = "workspace-invite";
const { createApp } = await import("../../src/app");
const { openDb } = await import("../../src/db");
const env = { SIMPUL_MASTER_KEY: Buffer.alloc(32, 1).toString("base64") };
const app = createApp(openDb(":memory:"), { debounceMs: 0,
  adapter: { chat: async () => ({ content: "Personal bot reply" }) } },
  { env, resolve: async () => ["93.184.216.34"],
    fetchFn: Object.assign(async () => Response.json({ choices: [{ message: { content: "ok" } }] }),
      { preconnect: fetch.preconnect }) });
const port = Number(new URL(process.env.SIMPUL_ORIGIN!).port);
const server = app.serve({ hostname: "127.0.0.1", port });
const stopWorker = app.services.startBotWorker();
process.once("SIGTERM", () => {
  stopWorker(); server.stop(true); rmSync(dir, { recursive: true, force: true });
});
