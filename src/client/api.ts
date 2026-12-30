import { createClient, routeTree } from "lugas/client";
import type { AppContract } from "lugas";
import type { SimpulApp } from "../app";

export function createSimpulTree(origin: string, headers?: Record<string, string>) {
  const client = createClient<AppContract<SimpulApp>>({ baseUrl: origin, credentials: "include", headers });
  return routeTree(client, {
    "/health": ["get"],
    "/api/echo": ["post"],
    "/api/echo/:id": ["get"],
    "/api/users": ["get"],
    "/api/channels": ["get", "post"],
    "/api/channels/:id": ["get"],
    "/api/channels/:id/members": ["post"],
    "/api/channels/:id/messages": ["get", "post"],
    "/api/channels/:id/messages/:mid/thread": ["get"],
    "/api/channels/:id/read": ["post"],
    "/api/search": ["get"],
  } as const);
}
