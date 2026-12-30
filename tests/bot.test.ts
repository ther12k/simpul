import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db";
import { migrateAuth } from "../src/auth";
import { createChannels } from "../src/channels";
import { migrateEvents } from "../src/events";
import { createBot, type ModelAdapter, type ModelReply } from "../src/bot";

function setup(adapter: ModelAdapter, opts = {}) {
  const db = openDb(":memory:");
  migrateAuth(db); migrateEvents(db);
  db.query("INSERT INTO users VALUES ('u1','Rizky','admin',0),('u2','Ana','member',0)").run();
  const channels = createChannels(db);
  const bot = createBot(db, channels, { adapter, debounceMs: 2000, ...opts });
  const b = bot.ensureBot("u1")!;
  const ch = channels.createChannel({ kind: "channel", name: "general", creatorId: "u1", memberIds: [b.id, "u2"] }) as any;
  return { db, channels, bot, botId: b.id, channelId: ch.channel.id };
}
const scripted = (replies: ModelReply[]): ModelAdapter => {
  let i = 0;
  return { chat: async () => replies[Math.min(i++, replies.length - 1)]! };
};

describe("slice2 bot", () => {
  test("mention trigger -> tool loop task.create + reply + audit", async () => {
    const { db, channels, bot, channelId } = setup(scripted([
      { toolCalls: [{ id: "1", name: "task.create", args: { title: "Ship Simpul" } }] },
      { content: "Task created." },
    ]));
    const msg = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot make task" }) as any;
    const jobs = bot.enqueueForMessage(msg.message);
    expect(jobs.length).toBe(1);
    expect((await bot.runJob(jobs[0]!.jobId)).status).toBe("done");
    expect((db.query("SELECT title FROM tasks").get() as any).title).toBe("Ship Simpul");
    const msgs = channels.listMessages(channelId, "u1") as any;
    expect(msgs.messages.at(-1).body).toBe("Task created.");
    const actions = bot.auditLog("u1").map((r: any) => r.action);
    expect(actions).toContain("tool.task.create");
    expect(actions).toContain("bot.job_done");
  });

  test("no self-trigger + hop>2 skipped", async () => {
    const { db, channels, bot, botId, channelId } = setup(scripted([{ content: "hi" }]));
    const self = channels.postMessage({ channelId, authorId: botId, body: "@RizkyBot loop" }) as any;
    expect(bot.enqueueForMessage(self.message).length).toBe(0);
    const m = channels.postMessage({ channelId, authorId: "u2", body: "@RizkyBot hi" }) as any;
    db.query("INSERT INTO bot_message_hops VALUES (?,?,NULL)").run(m.message.id, 2);
    expect(bot.enqueueForMessage(m.message).length).toBe(0); // hop 3
    const actions = bot.auditLog("u1").map((r: any) => r.action);
    expect(actions).toContain("bot.skip_self");
    expect(actions).toContain("bot.skip_hop");
  });

  test("kill switch blocks enqueue and run", async () => {
    const { channels, bot, channelId } = setup(scripted([{ content: "hi" }]));
    const m1 = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot one" }) as any;
    const [job] = bot.enqueueForMessage(m1.message);
    bot.setKill("bot:u1", true, "u1");
    expect((await bot.runJob(job!.jobId)).status).toBe("skipped");
    const m2 = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot two" }) as any;
    expect(bot.enqueueForMessage(m2.message).length).toBe(0);
  });

  test("daily cap + debounce coalesce", async () => {
    const { channels, bot, channelId } = setup(scripted([{ content: "hi" }]), { dailyCap: 1 });
    const m1 = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot a" }) as any;
    const m2 = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot b" }) as any;
    const j1 = bot.enqueueForMessage(m1.message);
    const j2 = bot.enqueueForMessage(m2.message);
    expect(j2[0]!.jobId).toBe(j1[0]!.jobId); // debounced
    await bot.runJob(j1[0]!.jobId);
    const m3 = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot c" }) as any;
    expect(bot.enqueueForMessage(m3.message).length).toBe(0); // cap 1/day
  });

  test("max tool calls enforced", async () => {
    const loop: ModelAdapter = { chat: async () => ({ toolCalls: [{ id: "x", name: "task.create", args: { title: "t" } }] }) };
    const { channels, bot, channelId } = setup(loop, { maxToolCalls: 3 });
    const m = channels.postMessage({ channelId, authorId: "u1", body: "@RizkyBot loop" }) as any;
    const [job] = bot.enqueueForMessage(m.message);
    const r = await bot.runJob(job!.jobId);
    expect(r.status).toBe("failed");
    expect(r.reason).toBe("max_tool_calls");
  });
});
