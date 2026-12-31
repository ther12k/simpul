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

const write = (client: Page, path: string, data: unknown) => client.request.post(path, {
  data, headers: { origin: new URL(client.url()).origin },
});

test("desktop workspace search, members, agent settings, BYOK and companion lifecycle", async ({ page }, testInfo) => {
  await page.goto("/");
  await passkey(page);
  const name = `Desktop${testInfo.repeatEachIndex}-${testInfo.retry}`;
  const botName = `${name}Bot`;
  const chat = page.getByRole("main");
  await register(page, name);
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
  await page.getByLabel("New member").selectOption({ label: botName });
  await page.getByRole("button", { name: "Add member" }).click();
  await expect(chat.getByText(botName, { exact: true }).and(chat.locator("span"))).toBeVisible();
  await page.getByRole("button", { name: "My Bot" }).click();
  await expect(page.getByText(`${botName} · Available`, { exact: true })).toBeVisible();
  if (await page.getByLabel("Stop all bots").count()) {
    await page.getByLabel("Stop all bots").click();
    await expect(page.getByText(`${botName} · Stopped`, { exact: true })).toBeVisible();
    await page.getByLabel("Stop all bots").click();
    await expect(page.getByText(`${botName} · Available`, { exact: true })).toBeVisible();
  }
  await page.getByLabel("Stop my bot").click();
  await expect(page.getByText(`${botName} · Stopped`, { exact: true })).toBeVisible();
  await page.getByLabel("Stop my bot").click();
  await expect(page.getByText(`${botName} · Available`, { exact: true })).toBeVisible();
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
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByRole("button", { name: "Conversation panel" }).click();
  await page.getByRole("button", { name: "Personal Bot", exact: true }).click();
  await page.getByRole("button", { name: "Message bot", exact: true }).click();
  await expect(chat.getByRole("heading", { name: botName, exact: true })).toBeVisible();
  const botMessage = chat.getByLabel("Message", { exact: true });
  await botMessage.fill("Plain request without a mention");
  await expect(botMessage).toHaveValue("Plain request without a mention");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "1 reply 1 unread", exact: true }).click();
  await expect(page.getByLabel("Thread messages").getByText("Personal bot reply")).toBeVisible();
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

    const { token } = await (await write(page, "/api/bot/companions", { name: "Reviewer", channelIds: [channelId],
      scopes: ["read", "suggest.write"] })).json();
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
    for (const theme of ["Light", "Dark"]) {
      await page.getByRole("button", { name: theme, exact: true }).click();
      const approved = page.locator(".approval-status.consumed");
      await expect(approved).toHaveCount(3); // Summary icon, queue row, request detail.
      const neutral = theme === "Light" ? "rgb(26, 26, 26)" : "rgb(242, 242, 242)";
      for (const chip of await approved.all()) {
        await expect(chip).toHaveCSS("color", neutral);
        const contrast = await chip.evaluate((node) => {
          const luminance = (color: string) => color.match(/\d+/g)!.map(Number)
            .map((value) => value / 255)
            .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i]!, 0);
          const style = getComputedStyle(node);
          const pair = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a);
          return (pair[0]! + 0.05) / (pair[1]! + 0.05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
    }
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

test("desktop keeps drafts scoped to each conversation and thread, even with a send in flight", async ({ page }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Draft Owner");
  const alpha = await createChannel(page, "draft-alpha");
  const beta = await createChannel(page, "draft-beta");
  const { channel: dm } = await (await write(page, "/api/channels", {
    kind: "dm", memberIds: [(await (await page.request.get("/api/bot")).json()).bot.id],
  })).json();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const composer = page.getByLabel("Message", { exact: true });
  await button("draft-alpha").click();
  for (const body of ["Thread A", "Thread B"])
    expect((await write(page, `/api/channels/${alpha}/messages`, { body })).status()).toBe(201);
  await composer.fill("alpha draft");
  await button("draft-beta").click();
  await expect(composer).toHaveValue("");
  await composer.fill("beta draft");
  await button(dm.name).click();
  await expect(composer).toHaveValue("");
  await composer.fill("DM draft");
  await button("draft-alpha").click();
  await expect(composer).toHaveValue("alpha draft");
  const openThread = (root: string) => page.locator("article").filter({ hasText: root }).getByRole("button", { name: "Thread", exact: true }).click();
  const reply = page.getByLabel("Reply in thread");
  await openThread("Thread A");
  await reply.fill("first thread draft");
  await openThread("Thread B");
  await expect(reply).toHaveValue("");
  await reply.fill("second thread draft");
  await button("Close thread").click();
  await openThread("Thread A");
  await expect(reply).toHaveValue("first thread draft");
  await button("Close thread").click();

  let notifySent = () => {};
  let release = () => {};
  const sent = new Promise<void>((resolve) => { notifySent = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const path = `**/api/channels/${alpha}/messages`;
  await page.route(path, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const result = await route.fetch();
    notifySent();
    await released;
    await route.fulfill({ response: result });
  });
  try {
    await button("Send").click();
    await sent;
    await button("draft-beta").click();
    await expect(composer).toHaveValue("beta draft");
  } finally {
    release();
  }
  await page.unrouteAll({ behavior: "wait" });
  await expect(composer).toHaveValue("beta draft");
  await button("draft-alpha").click();
  await expect(composer).toHaveValue("");
  await expect(page.getByLabel("Messages", { exact: true }).getByText("alpha draft", { exact: true })).toBeVisible();
  await openThread("Thread B");
  await expect(reply).toHaveValue("second thread draft");
  await button(dm.name).click();
  await expect(composer).toHaveValue("DM draft");
  const betaHistory = await (await page.request.get(`/api/channels/${beta}/messages`)).json();
  expect(betaHistory.messages).toEqual([]);
});

test("desktop marks only the displayed timeline and open thread as read", async ({ page, browser }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Thread Reader");
  const context = await browser.newContext();
  try {
    const peer = await context.newPage();
    await peer.goto(new URL(page.url()).origin);
    await passkey(peer);
    await register(peer, "Thread Author");
    const author = (await (await peer.request.get("/api/auth/status")).json()).user;
    const id = await createChannel(page, "thread-room", [author.id]);
    const path = `/api/channels/${id}/messages`;
    const add = async (body: string, parentId?: number) => {
      const res = await write(peer, path, { body, parentId });
      expect(res.status()).toBe(201);
      return (await res.json()).message.id as number;
    };
    const first = await add("First visible root");
    const second = await add("Second visible root");
    const reply = await add("First collapsed reply", first);
    await add("Second collapsed reply", second);
    await add("Newer timeline item");
    const messages = page.getByLabel("Messages", { exact: true });
    await expect(messages.getByText("Newer timeline item")).toBeVisible();
    await expect(messages.getByText(/collapsed reply/)).toHaveCount(0);
    const unread = async () => (await (await page.request.get("/api/channels")).json()).channels.find((c: { id: string }) => c.id === id).unread;
    await expect.poll(unread).toBe(2);
    const channel = page.getByRole("button", { name: /^thread-room/ });
    await expect(channel).toHaveText(/thread-room2/);
    await page.reload();
    await expect(channel).toHaveText(/thread-room2/);
    const threadButton = (root: string) => messages.locator("article").filter({ hasText: root }).getByRole("button");
    await expect(threadButton("First visible root")).toHaveAccessibleName("1 reply 1 unread");
    await threadButton("First visible root").click();
    await expect(page.getByLabel("Thread messages").getByText("First collapsed reply")).toBeVisible();
    await expect.poll(unread).toBe(1);
    await expect(threadButton("Second visible root")).toHaveAccessibleName("1 reply 1 unread");
    await page.getByRole("button", { name: "Context", exact: true }).click();
    await add("Reply while thread tab is hidden", reply);
    await expect(threadButton("First visible root")).toHaveAccessibleName("2 replies 1 unread");
    await expect.poll(unread).toBe(2);
    await page.getByRole("navigation", { name: "Conversation panel views" }).getByRole("button", { name: "Thread", exact: true }).click();
    await expect(page.getByLabel("Thread messages").getByText("Reply while thread tab is hidden")).toBeVisible();
    await expect.poll(unread).toBe(1);
    await threadButton("Second visible root").click();
    await expect.poll(unread).toBe(0);
  } finally {
    await context.close();
  }
});

test("desktop workspace tasks span conversations while linked tasks stay in their conversation", async ({ page }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Task Owner");
  const alpha = await createChannel(page, "tasks-alpha");
  const beta = await createChannel(page, "tasks-beta");
  const rail = page.getByRole("navigation", { name: "Desktop workspace views" });
  const main = page.getByRole("main");
  expect((await write(page, "/api/tasks", { title: "Alpha only", channelId: alpha })).status()).toBe(201);
  expect((await write(page, "/api/tasks", { title: "Beta only", channelId: beta })).status()).toBe(201);
  await page.getByRole("button", { name: "tasks-alpha", exact: true }).click();
  await rail.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Workspace tasks" })).toBeVisible();
  await expect(main.getByText("Alpha only")).toBeVisible();
  await expect(main.getByText("Beta only")).toBeVisible();
  await main.getByLabel("New task").fill("Workspace only");
  const add = () => main.getByRole("button", { name: "Add task" }).click();
  await add();
  await expect(main.getByText("Workspace only")).toBeVisible();
  await rail.getByRole("button", { name: "Chat", exact: true }).click();
  const tabs = main.getByRole("navigation", { name: "Conversation views" });
  await tabs.getByRole("button", { name: "Linked tasks 1" }).click();
  await expect(main.getByRole("heading", { name: "Linked tasks" })).toBeVisible();
  await expect(main.getByText("Alpha only")).toBeVisible();
  await expect(main.getByText("Beta only")).toHaveCount(0);
  await expect(main.getByText("Workspace only")).toHaveCount(0);
  await main.getByLabel("New task").fill("Alpha from linked view");
  await add();
  await expect(tabs.getByRole("button", { name: "Linked tasks 2" })).toHaveAttribute("aria-current", "page");
  await tabs.getByRole("button", { name: "Messages" }).click();
  await main.getByRole("button", { name: "Conversation panel" }).click();
  await page.getByRole("button", { name: "View linked tasks" }).click();
  await expect(main.getByText("Alpha from linked view")).toBeVisible();
  const { tasks } = await (await page.request.get("/api/tasks")).json();
  expect(tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "Workspace only", channelId: null }),
    expect.objectContaining({ title: "Alpha from linked view", channelId: alpha }),
  ]));
});

test("workspace and linked task pages advance independently beyond the old workspace cap", async ({ page }) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Task Pagination");
  const unrelated = await createChannel(page, "earlier-tasks");
  const target = await createChannel(page, "linked-pagination");
  for (let i = 1; i <= 201; i++) {
    expect((await write(page, "/api/tasks", { channelId: unrelated, title: `Earlier ${i}`, dueAt: i })).status()).toBe(201);
  }
  for (let i = 1; i <= 51; i++) {
    expect((await write(page, "/api/tasks", { channelId: target, title: `Linked ${i}`, dueAt: 1000 + i })).status()).toBe(201);
  }
  const defaultPage = await (await page.request.get("/api/tasks")).json();
  expect(defaultPage.tasks).toHaveLength(200);
  expect(defaultPage.total).toBe(252);
  expect(defaultPage.tasks.every((task: { channelId: string }) => task.channelId === unrelated)).toBe(true);
  expect((await page.request.get("/api/tasks?cursor=invalid")).status()).toBe(422);

  const main = page.getByRole("main");
  const rail = page.getByRole("navigation", { name: "Desktop workspace views" });
  const tabs = main.getByRole("navigation", { name: "Conversation views" });
  const loadMore = main.getByRole("button", { name: "Load more tasks" });
  await page.getByRole("button", { name: "linked-pagination", exact: true }).click();
  await tabs.getByRole("button", { name: "Linked tasks 51" }).click();
  await expect(main.getByRole("checkbox", { name: "Complete Linked 1", exact: true })).toBeVisible();
  await expect(main.getByRole("checkbox")).toHaveCount(50);
  await loadMore.click();
  await expect(main.getByRole("checkbox")).toHaveCount(51);
  await expect(loadMore).toHaveCount(0);
  const last = main.getByRole("checkbox", { name: "Complete Linked 51", exact: true });
  await last.click();
  await expect(last).toBeChecked();
  await expect(main.getByRole("checkbox")).toHaveCount(51);

  await rail.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(main.getByRole("checkbox")).toHaveCount(50);
  await expect(main.getByRole("checkbox", { name: "Complete Earlier 51", exact: true })).toHaveCount(0);
  await loadMore.click();
  await expect(main.getByRole("checkbox")).toHaveCount(100);
  await expect(main.getByRole("checkbox", { name: "Complete Earlier 51", exact: true })).toBeVisible();
  await expect(last).toHaveCount(0);

  await page.getByRole("button", { name: "earlier-tasks", exact: true }).click();
  await tabs.getByRole("button", { name: "Linked tasks 201" }).click();
  await expect(main.getByRole("checkbox")).toHaveCount(50);
  await expect(last).toHaveCount(0);
});

test("task drafts stay scoped across navigation and late saves clear only the submitted draft", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?theme=light");
  await passkey(page);
  await register(page, "Task Planner");
  const alpha = await createChannel(page, "Morning dispatch");
  const beta = await createChannel(page, "Evening dispatch");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const linked = page.getByRole("main").getByRole("button", { name: /^Linked tasks/ });
  const workspace = page.getByRole("navigation", { name: "Desktop workspace views" }).getByRole("button", { name: "Tasks", exact: true });
  const title = page.getByLabel("New task");
  const openLinked = async (channel: string) => { await button(channel).click(); await linked.click(); };
  await workspace.click();
  await title.fill("Review the dispatch log");
  await openLinked("Morning dispatch");
  await expect(title).toHaveValue("");
  await title.fill("Review the dispatch log");
  await openLinked("Evening dispatch");
  await expect(title).toHaveValue("");
  await title.fill("Schedule the evening handoff");
  await openLinked("Morning dispatch");
  await expect(title).toHaveValue("Review the dispatch log");

  let notify = () => {}, release = () => {};
  const sent = new Promise<void>((resolve) => { notify = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    notify();
    await released;
    await route.fulfill({ response });
  });
  try {
    await button("Add task").click();
    await sent;
    await workspace.click();
    await expect(title).toHaveValue("Review the dispatch log");
  } finally { release(); }
  await page.unrouteAll({ behavior: "wait" });
  await expect(title).toHaveValue("Review the dispatch log");
  await openLinked("Morning dispatch");
  await expect(title).toHaveValue("");
  await expect(page.getByText("Review the dispatch log", { exact: true })).toBeVisible();
  expect((await (await page.request.get("/api/tasks")).json()).tasks).toEqual([
    expect.objectContaining({ channelId: alpha, title: "Review the dispatch log" }),
  ]);
  expect((await write(page, "/api/tasks", { channelId: beta, title: "Confirm the evening manifest" })).status()).toBe(201);
  await openLinked("Evening dispatch");
  await expect(title).toHaveValue("Schedule the evening handoff");
  await expect(page.getByText("Confirm the evening manifest", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("r6-task-draft-desktop.png"), animations: "disabled" });
});

test("desktop workspace renders at 1280px in dark and light themes", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?demo&theme=dark");
  const rail = page.getByRole("navigation", { name: "Desktop workspace views" });
  await expect(rail).toBeVisible();
  await expect(page.getByRole("heading", { name: "# umum", exact: true })).toBeVisible();
  await expect(page.getByLabel("Thread messages").getByText("Siap, thread ini ya biar rapi.")).toBeVisible();
  for (const theme of ["dark", "light"]) {
    await page.getByRole("button", { name: theme === "dark" ? "Dark" : "Light", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    expect(await page.locator(".layout").evaluate((el) => el.scrollWidth)).toBe(1280);
    await page.screenshot({ path: testInfo.outputPath(`slice-8-desktop-${theme}.png`), animations: "disabled" });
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

test("desktop sidebar persists section order, collapsed categories, and grouped unread counts per user", async ({ page, browser }, testInfo) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Sidebar Owner");
  const button = (name: string, on = page) => on.getByRole("button", { name, exact: true });
  const options = (name: string) => button(`Options for ${name}`);
  await options("Channels").click();
  await button("New channel").click();
  await page.getByLabel("Channel name", { exact: true }).fill("Morning channel");
  await button("Create channel").click();
  await expect(page.getByRole("heading", { name: "# Morning channel" })).toBeVisible();
  await options("Workgroups (WAG)").click();
  await button("New workgroup").click();
  await page.getByLabel("Workgroup name", { exact: true }).fill("Shift WAG");
  await button("Create workgroup").click();
  await expect(page.getByRole("heading", { name: "Shift WAG" })).toBeVisible();
  await options("Workgroups (WAG)").click();
  await button("Move Workgroups (WAG) up").click();
  await button("New category").click();
  await page.getByLabel("Category name").fill("Ops");
  await button("Create category").click();
  await options("Ops").click();
  await button("Rename").click();
  await page.getByLabel("Category name").fill("Local ops");
  await button("Save name").click();
  await options("Shift WAG").click();
  await page.getByLabel("Category for Shift WAG").selectOption({ label: "Local ops" });
  const group = page.getByRole("group", { name: "Local ops", exact: true });
  await expect(group.getByRole("button", { name: "Shift WAG", exact: true })).toBeVisible();
  await button("Local ops").click();
  await expect(group.getByRole("button", { name: "Shift WAG", exact: true })).toHaveCount(0);
  await button("Channels").click();
  await page.reload();
  await expect(button("Channels")).toHaveAttribute("aria-expanded", "false");
  await expect(button("Local ops")).toHaveAttribute("aria-expanded", "false");
  expect(await page.locator(".sidebar-section").evaluateAll((el) => el.map((e) => e.getAttribute("aria-label"))))
    .toEqual(["Workgroups (WAG)", "Channels", "Direct messages"]);

  const context = await browser.newContext();
  try {
    const peer = await context.newPage();
    await peer.goto(new URL(page.url()).origin);
    await passkey(peer);
    await register(peer, "Sidebar Peer");
    const member = (await (await peer.request.get("/api/auth/status")).json()).user;
    const { channels } = await (await page.request.get("/api/channels")).json();
    const id = channels.find((c: { kind: string }) => c.kind === "workgroup").id;
    expect((await write(page, `/api/channels/${id}/members`, { userId: member.id })).status()).toBe(201);
    const rail = page.getByRole("navigation", { name: "Desktop workspace views" });
    await rail.getByRole("button", { name: "Tasks", exact: true }).click();
    await expect(button("Shift WAG", peer)).toBeVisible();
    await expect(peer.getByRole("group", { name: "Local ops" })).toHaveCount(0);
    expect((await write(peer, `/api/channels/${id}/messages`, { body: "Waiting in the WAG" })).status()).toBe(201);
    await expect(group.locator(".badge")).toHaveText("1");
    await expect(page.getByRole("region", { name: "Workgroups (WAG)" }).locator(".sidebar-section-head .badge")).toHaveText("1");
    await page.screenshot({ path: testInfo.outputPath("sidebar-grouped-unread.png"), animations: "disabled" });
    await group.getByRole("button", { name: /^Local ops/ }).click();
    await expect(group.getByRole("button", { name: /^Shift WAG/ })).toHaveText(/Shift WAG1/);
    await group.getByRole("button", { name: /^Shift WAG/ }).click();
    await expect(page.getByLabel("Messages", { exact: true }).getByText("Waiting in the WAG")).toBeVisible();
    await expect(group.locator(".badge")).toHaveCount(0);
  } finally { await context.close(); }
});

test("Spaces edit, restore, share and announce a sandboxed version without forcing another viewer", async ({ page, browser }, testInfo) => {
  await page.goto("/");
  await passkey(page);
  await register(page, "Space Owner");
  const context = await browser.newContext();
  try {
    const peer = await context.newPage();
    await peer.goto(new URL(page.url()).origin);
    await passkey(peer);
    await register(peer, "Space Peer");
    const member = (await (await peer.request.get("/api/auth/status")).json()).user;
    await createChannel(page, "space-room", [member.id]);
    await expect(peer.getByRole("heading", { name: "# space-room" })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Conversation views" });
    const main = page.getByRole("main");
    const button = (name: string) => main.getByRole("button", { name, exact: true });
    await nav.getByRole("button", { name: "Spaces", exact: true }).click();
    await button("New Space").click();
    await page.getByLabel("Space title").fill("Shift handoff");
    const literal = "<script>window.injected = true</script>";
    await page.getByLabel("Summary").fill(literal);
    await button("Save Space").click();
    const iframe = page.locator('iframe[title="Space preview: Shift handoff"]');
    const preview = iframe.contentFrame();
    await expect(preview.getByText(literal, { exact: true })).toBeVisible();
    await expect(preview.locator("script")).toHaveCount(0);
    await expect(iframe).toHaveAttribute("sandbox", "");
    await page.screenshot({ path: testInfo.outputPath("space-preview-desktop.png"), animations: "disabled" });
    await button("Edit").click();
    await page.getByLabel("Summary").fill("Revised handoff");
    await button("Save Space").click();
    await expect(preview.getByText("Revised handoff", { exact: true })).toBeVisible();
    await button("Versions").click();
    await button("Restore v1").click();
    await button("Confirm restore v1").click();
    await expect(preview.getByText(literal, { exact: true })).toBeVisible();
    await expect(iframe).toHaveAttribute("src", /version=3$/);
    await button("Share").click();
    await button("Present").click();
    await expect(peer.getByText("presented to this conversation")).toBeVisible();
    await expect(peer.locator("iframe")).toHaveCount(0);
    await peer.getByRole("button", { name: "View Space", exact: true }).click();
    await expect(peer.frameLocator('iframe[title="Space preview: Shift handoff"]').getByText(literal, { exact: true })).toBeVisible();
    await peer.setViewportSize({ width: 320, height: 740 });
    expect(await peer.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await peer.screenshot({ path: testInfo.outputPath("space-preview-mobile.png"), animations: "disabled" });
    await nav.getByRole("button", { name: "Messages", exact: true }).click();
    const link = main.getByRole("link", { name: "Open Space · v3" });
    await expect(link).toBeVisible();
    const sharedUrl = await link.getAttribute("href");
    await peer.goto(sharedUrl!);
    await expect(peer.frameLocator('iframe[title="Space preview: Shift handoff"]').getByText(literal, { exact: true })).toBeVisible();
  } finally { await context.close(); }
});

test("Space drafts keep their channel and base version when switching views", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?theme=light");
  await passkey(page);
  await register(page, "Space Editor");
  const alpha = await createChannel(page, "Dispatch planning");
  const beta = await createChannel(page, "Depot notes");
  const path = `/api/channels/${alpha}/spaces`;
  const existing = { template: "brief", title: "Dispatch handoff",
    data: { summary: "Confirm the morning dispatch plan.", sections: [] } };
  const { space } = await (await write(page, path, existing)).json();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const openSpaces = async (channel: string) => { await button(channel).click(); await button("Spaces").click(); };
  await openSpaces("Dispatch planning");
  await button("Open Space Dispatch handoff").click();
  await button("Edit").click();
  await page.getByLabel("Summary").fill("Finish the handoff after confirming the updated checklist.");
  await button("Messages").click();
  await openSpaces("Depot notes");
  await button("New Space").click();
  await page.getByLabel("Space title").fill("Depot checklist");
  await page.getByLabel("Template").selectOption("checklist");
  await page.getByLabel("Item label").fill("Confirm equipment is ready");
  await openSpaces("Dispatch planning");
  await button("Resume draft for Dispatch handoff").click();
  await expect(page.getByLabel("Summary")).toHaveValue("Finish the handoff after confirming the updated checklist.");
  expect((await write(page, `${path}/${space.id}`, { expectedVersion: 1, content: { ...existing,
    data: { ...existing.data, summary: "The revised plan is confirmed." } } })).status()).toBe(201);
  await button("Save Space").click();
  await expect(page.getByRole("alert")).toContainText("Space changed");
  await expect(page.getByLabel("Summary")).toHaveValue("Finish the handoff after confirming the updated checklist.");
  await button("Discard draft").click();
  await openSpaces("Depot notes");
  await expect(page.getByLabel("Space title")).toHaveValue("Depot checklist");
  await expect(page.getByLabel("Item label")).toHaveValue("Confirm equipment is ready");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: testInfo.outputPath("r6-space-draft-mobile.png"), animations: "disabled" });
  await button("Save Space").click();
  await expect(page.frameLocator('iframe[title="Space preview: Depot checklist"]').getByText("Confirm equipment is ready")).toBeVisible();
  expect((await (await page.request.get(`/api/channels/${beta}/spaces`)).json()).spaces).toEqual([
    expect.objectContaining({ title: "Depot checklist", version: 1 }),
  ]);
  expect((await (await page.request.get(`${path}/${space.id}`)).json()).space).toMatchObject({
    version: 2, data: { summary: "The revised plan is confirmed." },
  });
});
