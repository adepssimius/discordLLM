import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextChannel } from "discord.js";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boxbot, silentLog as log } from "../../test/kit.js";
import { scriptedBackend, type Scripted } from "../../test/scripted.js";
import { tool } from "../agent/backend.js";
import { loadCore, loadProfiles } from "../config.js";
import type { BriefThreads, Domain } from "../definition.js";
import { Profiles } from "../profile.js";
import { SessionManager } from "../session/manager.js";
import type { Schedule } from "../session/types.js";
import { openStore, type Store } from "../store/index.js";
import { sharedWorkspace } from "../workspace.js";
import { DiscordBot } from "./bot.js";
import { splitTurns } from "./briefs.js";

/** Just enough of Discord: one channel, the threads made in it, and an order of events. */
function discord() {
  const events: string[] = [];
  const threads = new Map<string, FakeThread>();
  let n = 0;
  let renameGate: Promise<void> | undefined;

  class FakeThread {
    archived = false;
    messages: { content?: string | undefined; poll?: unknown }[] = [];
    added: string[] = [];
    members = { add: async (id: string) => void this.added.push(id) };
    constructor(
      readonly id: string,
      public name: string,
      readonly autoArchiveDuration: number,
    ) {}
    isThread = () => true;
    async setArchived(v: boolean) {
      this.archived = v;
    }
    async setName(name: string) {
      await renameGate;
      this.name = name;
      events.push(`rename ${name}`);
    }
    async sendTyping() {}
    async send(o: string | { content?: string; poll?: unknown }) {
      const m: { content?: string | undefined; poll?: unknown } = typeof o === "string" ? { content: o } : { ...o };
      this.messages.push(m);
      events.push(`post ${this.id}${m.poll ? " poll" : ""}`);
      const id = `m${++n}`;
      const msg = {
        id,
        edit: async (e: string | { content?: string }) => {
          m.content = typeof e === "string" ? e : e.content;
          return msg;
        },
      };
      return msg;
    }
  }

  const channel = {
    id: "1001",
    type: ChannelType.GuildText,
    isThread: () => false,
    send: vi.fn(),
    threads: {
      create: async (o: { name: string; autoArchiveDuration: number }) => {
        const t = new FakeThread(`thread${threads.size + 1}`, o.name, o.autoArchiveDuration);
        threads.set(t.id, t);
        events.push(`thread ${o.name}`);
        return t;
      },
    },
  };
  return {
    events,
    threads,
    channel: channel as typeof channel & Pick<TextChannel, never>,
    holdRenames: (p: Promise<void> | undefined) => void (renameGate = p),
    fetch: vi.fn(async (id: string) => {
      if (id === channel.id) return channel;
      const t = threads.get(id);
      if (!t) throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      return t;
    }),
  };
}

let dir: string;
let store: Store;
let backend: Scripted;
let fake: ReturnType<typeof discord>;
let files: number;

const threadsOf: BriefThreads = {
  opening: "pending",
  settle: async (_s, current) => (files > 0 ? "pending" : current === "shipped" ? "shipped" : "no changes"),
};

function build(briefThreads: BriefThreads | undefined = threadsOf): { bot: DiscordBot; manager: SessionManager } {
  const env = { DATA_DIR: dir, BOT_TIMEZONE: "America/New_York", DISCORD_CHAT_CHANNEL_IDS: "1001" } as NodeJS.ProcessEnv;
  const core = loadCore(boxbot, env);
  const cfg = loadProfiles(boxbot, core, env)[0]!.cfg;
  const workspace = sharedWorkspace({ dir: cfg.workDir });
  const domain: Domain = {
    servers: {},
    ...(briefThreads ? { briefThreads } : {}),
    turn: (info) => ({
      systemPrompt: "x",
      tools: info.interactive
        ? [
            tool("ship", "Publish.", {}, async () => {
              files = 0;
              info.setBriefStatus("shipped");
              return { content: [{ type: "text", text: "shipped" }] };
            }),
          ]
        : [],
    }),
  };
  const manager = new SessionManager({ cfg, log, store, def: boxbot, backend, domain, workspace });
  const bot = new DiscordBot({
    cfg: core,
    def: boxbot,
    log,
    store,
    profiles: new Profiles([{ cfg, domain, workspace, manager }]),
    discord: {
      DISCORD_GUILD_ID: "1",
      DISCORD_BOT_TOKEN: "x",
      DISCORD_EDIT_INTERVAL_MS: 5,
      DISCORD_MAX_MESSAGES_PER_TURN: 5,
      CHAT_PENDING_MAX: 5,
    } as never,
  });
  (bot as unknown as { client: { channels: { fetch: unknown } } }).client.channels.fetch = fake.fetch;
  return { bot, manager };
}

const schedule = (over: Partial<Schedule> = {}): Schedule => ({
  id: 1,
  profile: "default",
  name: "morning-brief",
  cron: "0 6 * * *",
  prompt: "Run the daily brief.",
  channelId: null,
  enabled: true,
  createdBy: "123456789",
  createdAt: 0,
  lastRunAt: null,
  nextRunAt: null,
  ...over,
});

/** A person's message, put on the thread's lane the way onMessage does. */
async function say(bot: DiscordBot, threadId: string, content: string): Promise<void> {
  const session = (await store.sessions.byThread(threadId))!;
  (bot as unknown as { queue: { enqueue: (k: string, i: unknown) => void } }).queue.enqueue(session.id, {
    kind: "chat",
    actorId: "u1",
    authorName: "Sam",
    content,
    session,
    thread: fake.threads.get(threadId),
  });
}

const ship = { call: "mcp__bot__ship" };
const names = (): string[] => [...fake.threads.values()].map((t) => t.name);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T11:00:00Z") });
  dir = mkdtempSync(join(tmpdir(), "discordllm-briefs-"));
  store = await openStore(":memory:");
  backend = scriptedBackend();
  backend.script = [{ say: "Good morning." }];
  fake = discord();
  files = 1;
});
afterEach(async () => {
  vi.useRealTimers();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a brief with a thread of its own", () => {
  it("opens the thread first, then posts the brief and its poll inside it", async () => {
    const { bot } = build();
    backend.script = [
      { say: "Good morning." },
      { call: "mcp__bot__poll", input: { key: "soreness", question: "How sore?", options: ["1", "2"], multi: false } },
    ];
    await bot.postBrief(schedule());
    const t = fake.threads.get("thread1")!;
    await vi.waitFor(() => expect(t.messages).toHaveLength(2));

    expect(fake.events.slice(0, 3)).toEqual(["thread 2026-12-15 morning-brief [pending]", "post thread1", "post thread1 poll"]);
    expect(t.messages[0]?.content).toBe("Good morning.");
    expect(t.autoArchiveDuration).toBe(10_080);
    expect(fake.channel.send).not.toHaveBeenCalled();
    // Nobody hears about a message in a thread they are not in.
    expect(t.added).toEqual(["123456789"]);
    expect(backend.runs[0]?.prompt.text).toContain("this brief's own Discord thread");
  });

  it("dates it where the person is, not in UTC", async () => {
    vi.setSystemTime(new Date("2026-12-16T03:30:00Z")); // 22:30 on the 15th in New York
    await build().bot.postBrief(schedule());
    expect(names()).toEqual(["2026-12-15 morning-brief [pending]"]);
  });

  it("uses the day's thread again, even for two runs at once", async () => {
    const { bot } = build();
    await Promise.all([bot.postBrief(schedule()), bot.postBrief(schedule())]);
    await vi.waitFor(() => expect(backend.runs).toHaveLength(2));
    await bot.postBrief(schedule());
    await vi.waitFor(() => expect(backend.runs).toHaveLength(3));
    expect(names()).toEqual(["2026-12-15 morning-brief [pending]"]);

    vi.setSystemTime(new Date("2026-12-16T11:00:00Z"));
    await bot.postBrief(schedule());
    expect(names()).toHaveLength(2);
  });

  it("gives another schedule its own thread the same day", async () => {
    const { bot } = build();
    await bot.postBrief(schedule());
    await bot.postBrief(schedule({ id: 2, name: "week-ahead" }));
    expect(names()).toEqual(["2026-12-15 morning-brief [pending]", "2026-12-15 week-ahead [pending]"]);
  });

  it("wakes an archived thread, and replaces a deleted one without losing the conversation", async () => {
    const { bot } = build();
    await bot.postBrief(schedule());
    await vi.waitFor(() => expect(backend.runs).toHaveLength(1));
    const id = (await store.sessions.byThread("thread1"))!.id;

    fake.threads.get("thread1")!.archived = true;
    await bot.postBrief(schedule());
    expect(fake.threads.get("thread1")!.archived).toBe(false);
    await vi.waitFor(() => expect(backend.runs).toHaveLength(2));

    const gone = fake.threads.get("thread1")!;
    fake.threads.delete("thread1");
    fake.threads.set("other", gone);
    await bot.postBrief(schedule());
    expect((await store.sessions.byThread("thread2"))?.id).toBe(id);
  });

  it("does not open a second thread because Discord was briefly unreachable", async () => {
    const { bot } = build();
    await bot.postBrief(schedule());
    await vi.waitFor(() => expect(backend.runs).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    fake.fetch.mockImplementationOnce(async () => fake.channel as never).mockRejectedValueOnce(new Error("503"));
    await expect(bot.postBrief(schedule())).rejects.toThrow("503");
    expect(fake.threads.size).toBe(1);
  });
});

describe("the status in the title", () => {
  const ran = async (bot: DiscordBot): Promise<void> => {
    await bot.postBrief(schedule());
    await vi.waitFor(() => expect(backend.runs).toHaveLength(1));
    await vi.waitFor(async () => expect((await store.sessions.byThread("thread1"))?.status).toBe("idle"));
  };

  it("stays pending while the brief's work is unpublished, and turns shipped on the ship", async () => {
    const { bot } = build();
    await ran(bot);
    expect(names()).toEqual(["2026-12-15 morning-brief [pending]"]);
    backend.script = [ship, { say: "Done." }];
    await say(bot, "thread1", "push it");
    await vi.waitFor(() => expect(names()).toEqual(["2026-12-15 morning-brief [shipped]"]));
  });

  it("says when there was nothing to publish, and goes back to pending once there is", async () => {
    files = 0;
    const { bot } = build();
    await ran(bot);
    await vi.waitFor(() => expect(names()).toEqual(["2026-12-15 morning-brief [no changes]"]));
    files = 1;
    await say(bot, "thread1", "log soreness 3");
    await vi.waitFor(() => expect(names()).toEqual(["2026-12-15 morning-brief [pending]"]));
  });

  it("stays pending when the brief failed: that shows nothing about the day's work", async () => {
    files = 0;
    backend.fail = "boom";
    const { bot } = build();
    await ran(bot);
    await new Promise((r) => setTimeout(r, 30));
    expect(names()).toEqual(["2026-12-15 morning-brief [pending]"]);
  });

  it("does not hold up the conversation while Discord holds back a rename, and ends up right", async () => {
    const { bot } = build();
    await ran(bot);
    let release!: () => void;
    fake.holdRenames(new Promise((r) => (release = r)));
    backend.script = [ship, { say: "Done." }];
    await say(bot, "thread1", "push it");
    await vi.waitFor(() => expect(backend.runs).toHaveLength(2));
    backend.script = [{ say: "Logged." }];
    await vi.waitFor(async () => expect((await store.sessions.byThread("thread1"))?.briefStatus).toBe("shipped"));
    files = 1;
    await say(bot, "thread1", "one more thing");
    await vi.waitFor(async () => expect((await store.sessions.byThread("thread1"))?.briefStatus).toBe("pending"));
    release();
    await vi.waitFor(() =>
      expect(fake.events.filter((e) => e.startsWith("rename"))).toEqual([
        "rename 2026-12-15 morning-brief [shipped]",
        "rename 2026-12-15 morning-brief [pending]",
      ]),
    );
  });

  it("puts right a title a restart left behind, and leaves a name someone chose", async () => {
    const { bot } = build();
    await ran(bot);
    files = 0;
    const s = (await store.sessions.byThread("thread1"))!;
    await store.sessions.setBriefStatus(s.id, "shipped");
    await say(bot, "thread1", "thanks");
    await vi.waitFor(() => expect(names()).toEqual(["2026-12-15 morning-brief [shipped]"]));

    fake.threads.get("thread1")!.name = "race week!";
    files = 1;
    await say(bot, "thread1", "edit");
    await vi.waitFor(async () => expect((await store.sessions.byThread("thread1"))?.briefStatus).toBe("pending"));
    await new Promise((r) => setTimeout(r, 30));
    expect(names()).toEqual(["race week!"]);
  });
});

describe("a bot without brief threads", () => {
  it("posts to the channel as before", async () => {
    const edit = vi.fn(async () => ({ id: "m1" }));
    fake.channel.send.mockResolvedValue({ id: "m1", edit });
    Object.assign(fake.channel, { sendTyping: async () => undefined });
    const { bot } = build(null as never);
    await bot.postBrief(schedule());
    await vi.waitFor(() => expect(edit).toHaveBeenCalled());
    expect(fake.threads.size).toBe(0);
    expect(await store.sessions.byThread("m1")).toMatchObject({ title: "morning-brief 2026-12-15", briefStatus: null });
  });
});

describe("splitTurns", () => {
  const c = (id: number) => ({ kind: "chat", id });
  const b = (id: number) => ({ kind: "brief", id });
  it("keeps messages together and never folds a brief into them", () => {
    expect(splitTurns([c(1), c(2), b(3), c(4), c(5)])).toEqual([[c(1), c(2)], [b(3)], [c(4), c(5)]]);
    expect(splitTurns([b(1), b(2)])).toEqual([[b(1)], [b(2)]]);
  });
});
