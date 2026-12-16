import { expect, it } from "vitest";
import { mergeMentions } from "./bot.js";

it("collects everyone a batch of queued messages names, once, without the first author", () => {
  const sam = { actorId: "1", authorName: "Sam" };
  const alex = { actorId: "2", authorName: "Alex" };
  expect(mergeMentions([{ ...sam, mentions: [{ userId: "3", name: "Kim" }] }, { ...alex, mentions: [{ userId: "1", name: "Sam" }, { userId: "3", name: "Kim" }] }, sam])).toEqual([
    { userId: "3", name: "Kim" },
    { userId: "2", name: "Alex" },
  ]);
  expect(mergeMentions([sam])).toEqual([]);
});
