import { expect, test, type Page } from "@playwright/test";

async function passkey(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  await session.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
}

async function register(page: Page, name: string) {
  await page.getByLabel("Name", { exact: true }).fill(name);
  const invite = page.getByLabel("Invite code");
  if (await invite.isVisible()) await invite.fill("workspace-invite");
  await page.getByRole("button", { name: "Register passkey" }).click();
  await expect(page.getByRole("navigation", { name: /workspace views/i }).filter({ visible: true })).toBeVisible();
}

async function createChannel(page: Page, name: string, memberIds?: string[]) {
  const response = await page.request.post("/api/channels", {
    headers: { origin: new URL(page.url()).origin },
    data: { kind: "channel", name, memberIds },
  });
  expect(response.status()).toBe(201);
  const { channel } = await response.json();
  await page.reload();
  return channel.id as string;
}

test("desktop workspace search, members, agent settings, BYOK and companion lifecycle", async ({ page }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Desktop");
  await createChannel(page, "operations");
  await page.getByLabel("Message", { exact: true }).fill("shipment checklist");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByLabel("Messages").getByText("shipment checklist")).toBeVisible();
  await page.getByRole("button", { name: "Search messages" }).click();
  await page.getByRole("searchbox").fill("shipment");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open thread" })).toBeVisible();
  await page.getByRole("button", { name: "Open thread" }).click();
  await expect(page.getByRole("heading", { name: "Thread", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close thread" }).click();
  await page.getByRole("button", { name: "Channel members" }).click();
  await page.getByLabel("New member").selectOption({ label: "DesktopBot" });
  await page.getByRole("button", { name: "Add member" }).click();
  await expect(page.getByRole("main").getByText("DesktopBot", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "My Bot" }).click();
  await expect(page.getByText("DesktopBot · Available")).toBeVisible();
  if (await page.getByLabel("Stop all bots").count()) {
    await page.getByLabel("Stop all bots").click();
    await expect(page.getByText("DesktopBot · Stopped")).toBeVisible();
    await page.getByLabel("Stop all bots").click();
    await expect(page.getByText("DesktopBot · Available")).toBeVisible();
  }
  await page.getByLabel("Stop my bot").click();
  await expect(page.getByText("DesktopBot · Stopped")).toBeVisible();
  await page.getByLabel("Stop my bot").click();
  await expect(page.getByText("DesktopBot · Available")).toBeVisible();
  await page.getByLabel("BYOK endpoint").fill("https://model.example/v1");
  await page.getByLabel("Model ID").fill("workspace-model");
  await page.getByLabel("API key").fill("test-only-key");
  await expect(page.getByRole("button", { name: "Save BYOK" })).toBeDisabled();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText("Connection verified")).toBeVisible();
  await page.getByRole("button", { name: "Save BYOK" }).click();
  await expect(page.getByText("BYOK · workspace-model")).toBeVisible();
  await expect(page.getByLabel("API key")).toHaveValue("");
  await page.getByRole("button", { name: "Use Luna" }).click();
  await expect(page.getByText("Luna", { exact: true })).toBeVisible();
  await page.getByLabel("Companion name").fill("Scout");
  await page.getByRole("checkbox", { name: "operations" }).check();
  await page.getByLabel("Allow posting").uncheck();
  await page.getByRole("button", { name: "Attach companion" }).click();
  await expect(page.getByLabel("Companion token")).toHaveValue(/^simpul_ext_/);
  await expect(page.getByText("Scout · Read only")).toBeVisible();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Scout · Revoked")).toBeVisible();
  await expect(page.getByLabel("Companion token")).toHaveCount(0);
  await expect(page.getByText("companion.revoked", { exact: true })).toBeVisible();
});

test("hidden chat keeps unread messages and silent work updates refresh the current view", async ({ page, browser }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Reader");
  const peerContext = await browser.newContext();
  try {
    const peer = await peerContext.newPage();
    await peer.goto(new URL(page.url()).origin);
    await passkey(peer);
    await register(peer, "Teammate");
    const teammate = (await (await peer.request.get("/api/auth/status")).json()).user;
    const channelId = await createChannel(page, "review-room", [teammate.id]);
    const write = (client: Page, path: string, data: unknown) => client.request.post(path, {
      data, headers: { origin: new URL(client.url()).origin },
    });
    const unread = async () => {
      const rows = (await (await page.request.get("/api/channels")).json()).channels;
      return rows.find((c: { id: string }) => c.id === channelId).unread;
    };
    const rail = page.getByRole("navigation", { name: "Desktop workspace views" });
    const channel = page.getByRole("button", { name: /^review-room/ });
    await expect(channel).toBeVisible();
    await rail.getByRole("button", { name: "Tasks", exact: true }).click();
    expect((await write(peer, `/api/channels/${channelId}/messages`, { body: "Unread while in tasks" })).status()).toBe(201);
    await expect(channel).toHaveText(/review-room1/);
    expect(await unread()).toBe(1);
    expect((await write(peer, "/api/tasks", { channelId, title: "Live handoff" })).status()).toBe(201);
    await expect(page.getByText("Live handoff", { exact: true })).toBeVisible();
    await expect(rail.getByRole("button", { name: "Tasks", exact: true })).toHaveAttribute("aria-pressed", "true");

    const { token } = await (await write(page, "/api/bot/companions", { name: "Reviewer", channelIds: [channelId] })).json();
    expect(token).toMatch(/^simpul_ext_/);
    const suggestion = await page.request.post("/api/companion/action", {
      headers: { authorization: `Bearer ${token}` }, data: {
        action: "suggest.task.create", args: { channelId, title: "Approved handoff" },
      },
    });
    expect(suggestion.status()).toBe(202);
    await expect(page.getByRole("button", { name: "Approvals waiting 1" })).toBeVisible();
    await expect(page.getByText("Live handoff", { exact: true })).toBeVisible();
    await expect(page.locator(".toast")).toHaveCount(0);
    await rail.getByRole("button", { name: "Approvals", exact: true }).click();
    const details = page.getByRole("region", { name: "Request details" });
    await expect(details.getByText(/Approved handoff/)).toBeVisible();
    await expect(details.getByText(/Requested by Reviewer/)).toBeVisible();
    await details.getByRole("button", { name: "Approve once" }).click();
    await expect(page.getByText("No pending requests.")).toBeVisible();
    await page.getByRole("button", { name: "Approved", exact: true }).click();
    await expect(details.getByText("Approved", { exact: true })).toBeVisible();
    expect(await unread()).toBe(1);

    await rail.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByLabel("Messages", { exact: true }).getByText("Unread while in tasks")).toBeVisible();
    await expect.poll(unread).toBe(0);
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect((await write(peer, `/api/channels/${channelId}/messages`, { body: "Unread in background tab" })).status()).toBe(201);
    await expect(channel).toHaveText(/review-room1/);
    expect(await unread()).toBe(1);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(unread).toBe(0);

    await page.setViewportSize({ width: 360, height: 780 });
    const mobile = page.getByRole("navigation", { name: "Mobile workspace views" });
    await mobile.getByRole("button", { name: "Channels" }).click();
    expect((await write(peer, `/api/channels/${channelId}/messages`, { body: "Unread behind the mobile drawer" })).status()).toBe(201);
    await expect(channel).toHaveText(/review-room1/);
    expect(await unread()).toBe(1);
    await mobile.getByRole("button", { name: "Chat", exact: true }).click();
    await expect.poll(unread).toBe(0);
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.getByText("New direct message", { exact: true }).click();
    await page.getByRole("button", { name: "Teammate", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Teammate" })).toBeVisible();
    await page.getByRole("button", { name: "Conversation panel" }).click();
    await expect(page.getByRole("complementary", { name: "Conversation panel" })).toBeVisible();
    await expect(page.getByRole("button", { name: "2 members" })).toBeVisible();
    const peerChannels = (await (await peer.request.get("/api/channels")).json()).channels;
    expect(peerChannels.find((c: { kind: string }) => c.kind === "dm").name).toBe("Reader");
  } finally {
    await peerContext.close();
  }
});

test("mobile starts in chat, opens tasks and docs as separate views, and logout clears the workspace", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/");
  await passkey(page);
  await register(page, "MobileFirst");
  await createChannel(page, "private room");
  const nav = page.getByRole("navigation", { name: "Mobile workspace views" });
  await expect(nav.getByRole("button", { name: "Chat", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Documents" })).toHaveCount(0);
  await page.getByLabel("Message", { exact: true }).fill("private message");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByLabel("Messages", { exact: true }).getByText("private message", { exact: true })).toBeVisible();
  await nav.getByRole("button", { name: "Tasks" }).click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveCount(0);
  await page.getByLabel("New task").fill("private task");
  await page.getByRole("button", { name: "Add task" }).click();
  await expect(page.getByText("private task", { exact: true })).toBeVisible();
  await nav.getByRole("button", { name: "Docs" }).click();
  await expect(page.getByRole("heading", { name: "Documents" })).toBeVisible();
  await page.getByLabel("Upload document").setInputFiles({
    name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("private file"),
  });
  await expect(page.getByRole("complementary", { name: "Document stage" }).getByText("private file")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole("button", { name: "Close document" }).click();
  await nav.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByLabel("Message", { exact: true }).fill("private draft");
  await nav.getByRole("button", { name: "Channels", exact: true }).click();
  await page.getByRole("button", { name: "Logout" }).click();
  await expect(page.getByRole("button", { name: "Login with passkey" })).toBeVisible();
  await register(page, "MobileSecond");
  await expect(page.getByLabel("Message", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
  await expect(page.getByText("private message", { exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Tasks" }).click();
  await expect(page.getByText("private task", { exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Docs" }).click();
  await expect(page.getByText("report.txt", { exact: true })).toHaveCount(0);
});
