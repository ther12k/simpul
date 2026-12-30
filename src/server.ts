import { app } from "./app";

// Slice 0a is an unauthenticated bootstrap/demo only: echo/upload/SSE are
// test routes and there is no identity boundary yet. Bind loopback
// explicitly so the dev server can never be exposed on a public interface;
// HOST may only select another loopback address. Lift this restriction only
// together with the identity slice, never by deploying slice 0a as-is.
// Numeric loopback only: a name like "localhost" can resolve to a
// non-loopback address under hostile/broken host configuration.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

export function resolveBindHost(host: string | undefined = process.env.HOST): string {
  const bind = host?.trim() || "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(bind)) {
    throw new Error(
      `HOST=${bind} refused: slice 0a is loopback-only (unauthenticated, non-production)`,
    );
  }
  return bind;
}

if (import.meta.main) {
  const server = app.serve({
    hostname: resolveBindHost(),
    port: Number(process.env.PORT ?? 3000),
  });
  console.log(`simpul listening on ${server.url} (loopback-only, slice 0a demo)`);
}
