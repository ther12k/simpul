import { defineApp, form, json, problem, route, sse } from "lugas";
import { z } from "zod";
import { journalMode, openDb, recordSmoke } from "./db";
import { createAuth, ORIGIN, type Role } from "./auth";

export const LUGAS_PIN = "83a95775aa4c28bc12afee60fa396ed34f1830e8";


const indexHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Simpul</title></head>
<body><div id="root">Simpul loading…</div>
<script type="module" src="/assets/main.js"></script></body></html>`;

const withCookie = (status: number, body: unknown, setCookie: string) =>
  new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", "set-cookie": setCookie },
  });

const registerOptionsBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  inviteCode: z.string().max(200).optional(),
});
const registerVerifyBody = z.object({
  userId: z.string().min(1), challenge: z.string().min(1),
  response: z.object({
    id: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1), attestationObject: z.string().min(1),
      transports: z.array(z.string()).optional(),
    }),
  }),
});
const loginVerifyBody = z.object({
  challenge: z.string().min(1),
  response: z.object({
    id: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1), authenticatorData: z.string().min(1),
      signature: z.string().min(1), userHandle: z.string().nullable().optional(),
    }),
  }),
});

export function createApp(db = openDb()) {
  const auth = createAuth(db);
  const { passkeys, sessions, csrf, authRate } = auth;
  return defineApp({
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
    "/api/auth/status": {
      GET: route({
        handler: async (ctx) => {
          const session = await sessions.authenticate(ctx.request);
          const user = session ? auth.getUser(session.data.userId) : null;
          return json(200, { bootstrap: auth.userCount() === 0, user, origin: ORIGIN });
        },
      }),
    },
    "/api/auth/register/options": {
      POST: route({
        before: [csrf, authRate],
        body: registerOptionsBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof registerOptionsBody>;
          const session = await sessions.authenticate(ctx.request);
          let userId: string, name: string, role: Role, mode: string;
          if (session && auth.getUser(session.data.userId)) {
            // Logged in: add another passkey to own account.
            const user = auth.getUser(session.data.userId)!;
            userId = user.id; name = user.name; role = user.role; mode = "self";
          } else if (auth.userCount() === 0) {
            if (!body.name) return problem(422, { title: "name required", status: 422 });
            userId = crypto.randomUUID(); name = body.name; role = "admin"; mode = "bootstrap";
          } else if (auth.inviteCode && body.inviteCode === auth.inviteCode) {
            if (!body.name) return problem(422, { title: "name required", status: 422 });
            userId = crypto.randomUUID(); name = body.name; role = "member"; mode = "invite";
          } else {
            return problem(403, { title: "Registration closed; invite code required", status: 403 });
          }
          const exclude = db.query("SELECT credential_id FROM passkey_credentials WHERE user_id = ?")
            .all(userId) as { credential_id: string }[];
          const { options, challenge } = await passkeys.registrationOptions({
            userId, userName: name, excludeCredentialIds: exclude.map((r) => r.credential_id),
          });
          // Bind ceremony server-side: client-supplied challenge alone is not trusted.
          db.query("DELETE FROM pending_registrations WHERE expires_at < ?").run(Date.now());
          db.query("INSERT INTO pending_registrations VALUES (?,?,?,?,?,?)")
            .run(challenge, userId, name, role, mode, Date.now() + 300_000);
          return json(200, { options, challenge, userId, mode });
        },
      }),
    },
    "/api/auth/register/verify": {
      POST: route({
        before: [csrf, authRate],
        body: registerVerifyBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof registerVerifyBody>;
          const pending = db.query("SELECT * FROM pending_registrations WHERE challenge = ?")
            .get(body.challenge) as any;
          if (!pending || pending.user_id !== body.userId || Date.now() >= pending.expires_at) {
            return problem(401, { title: "Registration ceremony expired or unknown", status: 401 });
          }
          if (pending.mode === "self") {
            const session = await sessions.authenticate(ctx.request);
            if (session?.data.userId !== pending.user_id) {
              return problem(403, { title: "Session required to add a passkey", status: 403 });
            }
          }
          if (pending.mode === "bootstrap" && auth.userCount() > 0) {
            return problem(409, { title: "Bootstrap already completed", status: 409 });
          }
          let credential;
          try {
            credential = await passkeys.verifyRegistration({
              response: body.response, expectedChallenge: body.challenge,
            });
          } catch {
            return problem(401, { title: "Passkey verification failed", status: 401 });
          }
          if (auth.credentialById(credential.credentialId)) {
            return problem(409, { title: "Credential already registered", status: 409 });
          }
          db.transaction(() => {
            if (pending.mode !== "self") {
              // Re-check bootstrap inside the transaction (race: two first users).
              if (pending.mode === "bootstrap" && auth.userCount() > 0) throw new Error("bootstrap-raced");
              db.query("INSERT INTO users (id,name,role,created_at) VALUES (?,?,?,?)")
                .run(pending.user_id, pending.name, pending.role, Date.now());
            }
            db.query(`INSERT INTO passkey_credentials
              (credential_id,user_id,public_key,counter,transports,created_at) VALUES (?,?,?,?,?,?)`)
              .run(credential.credentialId, pending.user_id, credential.publicKey, credential.counter,
                credential.transports ? JSON.stringify(credential.transports) : null, Date.now());
            db.query("DELETE FROM pending_registrations WHERE challenge = ?").run(body.challenge);
          })();
          const issued = await sessions.issue({ userId: pending.user_id });
          return withCookie(201, { ok: true, user: auth.getUser(pending.user_id) }, issued.setCookie);
        },
      }),
    },
    "/api/auth/login/options": {
      POST: route({
        before: [csrf, authRate],
        handler: async () => {
          const { options, challenge } = await passkeys.authenticationOptions();
          return json(200, { options, challenge });
        },
      }),
    },
    "/api/auth/login/verify": {
      POST: route({
        before: [csrf, authRate],
        body: loginVerifyBody,
        handler: async (ctx) => {
          const body = ctx.body as z.infer<typeof loginVerifyBody>;
          const credential = auth.credentialById(body.response.id);
          if (!credential) return problem(401, { title: "Unknown credential", status: 401 });
          let counter: number;
          try {
            ({ counter } = await passkeys.verifyAuthentication({
              response: body.response, expectedChallenge: body.challenge, credential,
            }));
          } catch {
            return problem(401, { title: "Passkey verification failed", status: 401 });
          }
          db.query("UPDATE passkey_credentials SET counter = ?, last_used_at = ? WHERE credential_id = ?")
            .run(counter, Date.now(), credential.credentialId);
          const issued = await sessions.issue({ userId: credential.userId });
          return withCookie(200, { ok: true, user: auth.getUser(credential.userId) }, issued.setCookie);
        },
      }),
    },
    "/api/auth/logout": {
      POST: route({
        before: [csrf, sessions.guard()],
        handler: async (ctx) => {
          const destroyed = await sessions.destroy(ctx.request);
          return withCookie(200, { ok: true }, destroyed.setCookie);
        },
      }),
    },
    "/api/me": {
      GET: route({
        before: [sessions.guard()],
        handler: (ctx) => {
          const user = auth.getUser(ctx.session!.data.userId);
          if (!user) return problem(401, { title: "Unauthorized", status: 401 });
          return json(200, { user });
        },
      }),
    },
    "/api/echo/:id": {
      GET: route({
        params: z.object({ id: z.string().min(1) }),
        handler: ({ params }) => json(200, { id: params.id, echo: true }),
      }),
    },
    "/api/echo": {
      POST: route({
        before: [csrf, sessions.guard()],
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
        before: [sessions.guard()],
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
        before: [csrf, sessions.guard()],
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
}

export const app = createApp();
export type SimpulApp = ReturnType<typeof createApp>;
export default app;
