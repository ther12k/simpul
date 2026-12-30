import { createClient, routeTree } from "lugas/client";
import type { AppContract } from "lugas";
import type { SimpulApp } from "../app";

export function createSimpulTree(origin: string) {
  const client = createClient<AppContract<SimpulApp>>({ baseUrl: origin, credentials: "include" });
  return routeTree(client, {
    "/health": ["get"],
    "/api/echo": ["post"],
    "/api/echo/:id": ["get"],
  } as const);
}
