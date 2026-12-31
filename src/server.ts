import { app } from "./app";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

export function resolveBindHost(host?: string): string {
  const bind = host?.trim() || "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(bind)) throw new Error("HOST refused: Simpul binds numeric loopback only");
  return bind;
}

if (import.meta.main) {
  const server = app.serve({ hostname: resolveBindHost(process.env.HOST), port: Number(process.env.PORT ?? 3000) });
  const stopWorker = app.services.startBotWorker();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    stopWorker();
    server.stop(true);
  });
  console.log(`simpul listening on ${server.url}`);
}
