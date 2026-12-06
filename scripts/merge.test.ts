import { expect, test } from "bun:test";
import { merge3 } from "../src/merge";

const doc = (...lines: string[]) => lines.join("\n");

test("edits in different places from both sides are kept", () => {
  const base = doc("# T", "", "One.", "", "Two.", "", "Three.");
  const mine = doc("# T", "", "One, mine.", "", "Two.", "", "Three.");
  const theirs = doc("# T", "", "One.", "", "Two.", "", "Three, theirs.");
  expect(merge3(base, mine, theirs)).toEqual({ text: doc("# T", "", "One, mine.", "", "Two.", "", "Three, theirs."), conflicts: 0 });
});

test("the same edit on both sides is not a conflict", () => {
  const base = "a\n\nb";
  expect(merge3(base, "a2\n\nb", "a2\n\nb2")).toEqual({ text: "a2\n\nb2", conflicts: 0 });
});

test("two edits in one paragraph merge by word", () => {
  const base = "I hit this every week. My drafts come back with a note.";
  const mine = "I hit this every day. My drafts come back with a note.";
  const theirs = "I hit this every week. My drafts come back with a caveat.";
  expect(merge3(base, mine, theirs)).toEqual({ text: "I hit this every day. My drafts come back with a caveat.", conflicts: 0 });
});

test("a true conflict keeps my text and is counted", () => {
  const base = "a\n\nThe cat sat.\n\nz";
  const mine = "a\n\nThe cat slept.\n\nz";
  const theirs = "a2\n\nThe cat ran.\n\nz";
  const result = merge3(base, mine, theirs);
  expect(result.conflicts).toBe(1);
  expect(result.text).toBe("a2\n\nThe cat slept.\n\nz");
});

test("a paragraph I edited that they deleted is a conflict and survives", () => {
  const result = merge3("a\n\nb\n\nc", "a\n\nb mine\n\nc", "a\n\nc");
  expect(result.conflicts).toBe(1);
  expect(result.text).toContain("b mine");
});

test("an outside write that already holds my edit and adds to it is taken whole", () => {
  const base = "# T\n\nEnd.\n";
  const mine = "# T\n\nEnd. Mine.\n";
  const longer = mine + "\nExternal paragraph.\n";
  expect(merge3(base, mine, longer)).toEqual({ text: longer, conflicts: 0 });
  expect(merge3(base, longer, mine)).toEqual({ text: longer, conflicts: 0 });
});

test("when one side did not change, the other wins whole", () => {
  expect(merge3("a", "a", "b")).toEqual({ text: "b", conflicts: 0 });
  expect(merge3("a", "b", "a")).toEqual({ text: "b", conflicts: 0 });
});

test("a stale rewrite from the same base keeps my edit and their other edits", () => {
  const base = doc("Intro.", "", "I hit this every week.", "", "Ending.");
  const mine = doc("Intro.", "", "I hit this every day.", "", "Ending.");
  const theirs = doc("Intro, rewritten.", "", "I hit this every week.", "", "Ending, rewritten.");
  expect(merge3(base, mine, theirs)).toEqual({ text: doc("Intro, rewritten.", "", "I hit this every day.", "", "Ending, rewritten."), conflicts: 0 });
});

test("huge differing texts fall back to a conflict instead of hanging", () => {
  const big = (tag: string) => Array.from({ length: 5000 }, (_, i) => tag + i).join("\n");
  const result = merge3("x", big("m"), big("t"));
  expect(result.conflicts).toBe(1);
  expect(result.text).toBe(big("m"));
});
