import { expect, test } from "bun:test";
import { editLines, editTitle } from "../src/edit-title";
import { createHistory, recordTitle, parseIndex } from "../src/history";

const before = "# Essay\n\nIntro stays.\n\nOld claim to drop.\n\nEnd.\n";
const after = "# Essay\n\nIntro stays.\n\nA story about an acquisition.\n\nEnd.\n";

test("an edit is shown as removed and added lines", () => {
  expect(editLines(before, after)).toBe("- Old claim to drop.\n+ A story about an acquisition.");
});

test("a long deletion does not crowd out the additions", () => {
  const huge = Array.from({ length: 2000 }, (_, i) => "Removed paragraph " + i + " " + "x".repeat(100)).join("\n\n");
  const diff = editLines(huge, "New idea.");
  expect(diff).toContain("+ New idea.");
  expect(diff.length).toBeLessThan(12_000);
});

test("the model's name is used, and the local summary stands in without one", async () => {
  expect(await editTitle(before, after, async () => "Added acquisition stories")).toEqual({ title: "Added acquisition stories", model: true });
  const none = await editTitle(before, after, async () => null);
  expect(none.model).toBe(false);
  expect(none.title).toContain("Essay");
  const failed = await editTitle(before, after, async () => { throw new Error("offline"); });
  expect(failed.model).toBe(false);
});

test("a title belongs to the edit it was made for", () => {
  const index = { version: 1 as const, known: "k", entries: [{ at: 5, last: 9, before: "a" }, { at: 1, last: 2, before: "b" }] };
  const named = recordTitle(index, 5, 9, "Added stories");
  expect(named.entries[0]).toEqual({ at: 5, last: 9, before: "a", title: "Added stories", titleLast: 9 });
  // The edit wrote again while the name was being made: the name is dropped.
  expect(recordTitle(index, 5, 8, "Late").entries[0].title).toBeUndefined();
  expect(parseIndex(JSON.stringify(named)).entries[0].title).toBe("Added stories");
});

test("history stores the title", async () => {
  const store = new Map<string, string>();
  let index: unknown = null;
  const history = createHistory({
    readIndex: async () => index,
    writeIndex: async json => { index = json; },
    readBlob: async hash => store.get(hash) ?? null,
    writeBlob: async (hash, text) => { store.set(hash, text); },
    prune: async () => {},
  }, () => 1_000_000);
  await history.load();
  await history.wrote("one", "two");
  const [entry] = history.entries();
  await history.title(entry.at, entry.last, "Rewrote the opening");
  expect(history.entries()[0].title).toBe("Rewrote the opening");
});
