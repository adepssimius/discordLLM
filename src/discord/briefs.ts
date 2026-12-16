import type { TextChannel, ThreadChannel } from "discord.js";
import type { BriefThreads } from "../definition.js";
import type { Logger } from "../logger.js";
import type { Schedule, Session } from "../session/types.js";
import type { Store } from "../store/index.js";

/**
 * Briefs that live in a thread of their own (`Domain.briefThreads`).
 *
 * One thread per schedule per day, titled `2026-12-15 morning-brief [pending]`.
 * What the suffix says is the bot's business; keeping the title true is this
 * file's.
 *
 * The status is stored with the session, and the title is drawn from it. Not
 * the other way round: Discord allows about two renames of a thread in ten
 * minutes and holds the rest back, so the title can lag behind by a while, and
 * a restart loses whatever was waiting. The next turn in the thread puts right
 * a title that was left behind.
 */

/** A week, Discord's longest: an unfinished day stays in the channel list that long. */
export const BRIEF_ARCHIVE_MINUTES = 10_080;

/** Discord's code for a channel or thread that no longer exists. */
const UNKNOWN_CHANNEL = 10003;

export const briefThreadName = (title: string, status: string): string => `${title} [${status}]`.slice(0, 100);

export interface BriefDeskDeps {
  readonly log: Logger;
  readonly store: Store;
  /** Rejects when the fetch fails; discord.js's `client.channels.fetch`. */
  readonly fetchChannel: (id: string) => Promise<unknown>;
}

export interface OpenBrief {
  readonly profile: string;
  readonly schedule: Schedule;
  readonly channel: TextChannel;
  /** `2026-12-15 morning-brief`, dated in the profile's time zone. */
  readonly title: string;
  readonly opening: string;
  /** Files the session once the thread exists. */
  readonly create: (threadId: string) => Promise<Session>;
}

export class BriefDesk {
  /**
   * Opening a thread and changing a status each read before they write. One at
   * a time, so two runs of one schedule cannot both find no thread and open
   * two. Renames are never waited for in here.
   */
  private tail: Promise<unknown> = Promise.resolve();
  private readonly renaming = new Map<string, number>();

  constructor(private readonly deps: BriefDeskDeps) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** The day's thread for a schedule: the one that exists, or a new one. */
  open(b: OpenBrief): Promise<{ session: Session; thread: ThreadChannel }> {
    return this.serial(async () => {
      const { log, store } = this.deps;

      const existing = await store.sessions.briefByTitle(b.profile, b.channel.id, b.title);
      if (existing) {
        const thread = await this.fetchThread(existing.threadId);
        if (thread) {
          if (thread.archived) await thread.setArchived(false);
          log.info({ sessionId: existing.id, threadId: thread.id }, "brief run again in the day's thread");
          return { session: existing, thread };
        }
        // Someone deleted the thread. The conversation and its working
        // directory may still hold unfinished work, so they get a new one.
        const replacement = await this.createThread(b, existing.briefStatus ?? b.opening);
        await store.sessions.bindThread(existing.id, replacement.id);
        return { session: (await store.sessions.byId(existing.id)) ?? existing, thread: replacement };
      }

      // Thread first, then the row: a thread with no row is untidy, a row with
      // no thread is a brief nobody can reach.
      const thread = await this.createThread(b, b.opening);
      return { session: await b.create(thread.id), thread };
    });
  }

  private async createThread(b: OpenBrief, status: string): Promise<ThreadChannel> {
    const thread = (await b.channel.threads.create({
      name: briefThreadName(b.title, status),
      autoArchiveDuration: BRIEF_ARCHIVE_MINUTES,
    })) as ThreadChannel;
    // Discord only notifies a thread's members, and nobody is in a new one.
    // Without this the brief would arrive in silence.
    if (b.schedule.createdBy && /^\d{5,25}$/.test(b.schedule.createdBy)) {
      await thread.members
        .add(b.schedule.createdBy)
        .catch((e: unknown) => this.deps.log.warn({ err: e, threadId: thread.id }, "could not add the schedule's owner to the brief thread"));
    }
    return thread;
  }

  /** Undefined only when the thread is really gone; any other failure is thrown, not mistaken for that. */
  private async fetchThread(id: string): Promise<ThreadChannel | undefined> {
    try {
      const ch = (await this.deps.fetchChannel(id)) as ThreadChannel | null;
      return ch?.isThread() ? ch : undefined;
    } catch (e) {
      if ((e as { code?: unknown }).code === UNKNOWN_CHANNEL) return undefined;
      throw e;
    }
  }

  /** Records a status and retitles the thread. Does nothing for a session without one. */
  setStatus(sessionId: string, status: string): Promise<void> {
    return this.serial(() => this.change(sessionId, async () => status));
  }

  /** After a turn: asks the bot where the thread stands now. */
  settle(sessionId: string, threads: BriefThreads): Promise<void> {
    return this.serial(() => this.change(sessionId, (session, current) => threads.settle(session, current)));
  }

  private async change(
    sessionId: string,
    decide: (session: Session, current: string) => Promise<string | undefined>,
  ): Promise<void> {
    const { log, store } = this.deps;
    const session = await store.sessions.byId(sessionId);
    if (!session || session.briefStatus === null) return;
    const status = (await decide(session, session.briefStatus)) ?? session.briefStatus;
    const changed = status !== session.briefStatus;
    if (changed) {
      await store.sessions.setBriefStatus(sessionId, status);
      log.info({ sessionId, from: session.briefStatus, to: status }, "brief status changed");
    }
    void this.retitle(session, status, changed).catch((e: unknown) =>
      log.warn({ err: e, sessionId, status }, "could not retitle the brief's thread"),
    );
  }

  private async retitle(session: Session, status: string, changed: boolean): Promise<void> {
    const id = session.id;
    const waiting = this.renaming.get(id) ?? 0;
    // With a rename still waiting, the name Discord shows says nothing about
    // the name it is about to have.
    if (!changed && waiting > 0) return;
    this.renaming.set(id, waiting + 1);
    try {
      const thread = await this.fetchThread(session.threadId);
      if (!thread) return;
      // Someone gave it a name of their own. Leave it.
      if (!thread.name.startsWith(session.title)) return;
      const name = briefThreadName(session.title, status);
      if (thread.name === name && waiting === 0) return;
      if (thread.archived) await thread.setArchived(false);
      await thread.setName(name);
    } finally {
      const left = (this.renaming.get(id) ?? 1) - 1;
      if (left > 0) this.renaming.set(id, left);
      else this.renaming.delete(id);
    }
  }
}

/**
 * Splits a batch of waiting work into turns. Messages that arrived together
 * are one turn; a brief is always a turn of its own, in its place in the
 * order. Both can wait on one lane, now that a brief can run again in a thread
 * people are talking in.
 */
export function splitTurns<T extends { readonly kind: string }>(batch: readonly T[]): T[][] {
  const turns: T[][] = [];
  for (const item of batch) {
    const last = turns.at(-1);
    if (item.kind === "chat" && last?.[0]?.kind === "chat") last.push(item);
    else turns.push([item]);
  }
  return turns;
}
