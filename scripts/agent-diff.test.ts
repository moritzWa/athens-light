import { expect, test } from "bun:test";
import { Schema, type Node } from "@tiptap/pm/model";
import { changeRegions, commonPairs, diffDocs, type Change } from "../src/agent-diff";
import { whenLabel } from "../src/agent-diff-ui";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    heading: { group: "block", content: "inline*", attrs: { level: { default: 2 } } },
    image: { group: "block", atom: true, attrs: { src: {}, alt: { default: "" }, title: { default: null } } },
    text: { group: "inline" },
  },
});
const doc = (...paragraphs: string[]): Node => schema.node("doc", null, paragraphs.map(text => schema.node("paragraph", null, text ? [schema.text(text)] : [])));
const textAt = (d: Node, from: number, to: number) => d.textBetween(from, to);
const added = (d: Node, changes: Change[]) => changes.flatMap(c => (c.kind === "added" ? [textAt(d, c.from, c.to)] : []));
const deleted = (changes: Change[]) => changes.flatMap(c => (c.kind === "deleted" ? [c.text] : []));

test("identical documents have no changes", () => {
  const result = diffDocs(doc("One.", "Two."), doc("One.", "Two."));
  expect(result).toEqual({ changes: [], added: 0, deleted: 0 });
});

test("a replaced word is a deletion and an addition in the same place", () => {
  const before = doc("The quick brown fox.", "Second.");
  const after = doc("The quick red fox.", "Second.");
  const { changes, added: a, deleted: d } = diffDocs(before, after);
  expect(added(after, changes)).toEqual(["red"]);
  expect(deleted(changes)).toEqual(["brown"]);
  expect(changes.find(c => c.kind === "deleted")).toMatchObject({ block: false, pos: 1 + "The quick ".length });
  expect([a, d]).toEqual([1, 1]);
});

test("added words across a gap merge into one highlight, but not across paragraphs", () => {
  const before = doc("Start.", "End.");
  const after = doc("Start has more words now.", "End.");
  const { changes } = diffDocs(before, after);
  expect(added(after, changes)).toEqual(["has more words now"]);
});

test("a deleted paragraph is one block change placed before the paragraph that follows", () => {
  const before = doc("Keep one.", "Remove this whole paragraph.", "Keep two.");
  const after = doc("Keep one.", "Keep two.");
  const { changes } = diffDocs(before, after);
  expect(changes).toEqual([{ kind: "deleted", pos: after.child(0).nodeSize, text: "Remove this whole paragraph.", block: true }]);
});

test("a deleted last paragraph goes after the last one", () => {
  const before = doc("Keep.", "Gone at the end.");
  const after = doc("Keep.");
  expect(diffDocs(before, after).changes).toEqual([{ kind: "deleted", pos: after.content.size, text: "Gone at the end.", block: true }]);
});

test("deleted headings retain their level, without turning paragraph deletions into headings", () => {
  for (const level of [1, 2, 3, 4, 5, 6]) {
    const before = schema.node("doc", null, [
      schema.node("heading", { level }, [schema.text("A listing that raised no money")]),
      ...doc("Removed paragraph.", "Keep.").content.content,
    ]);
    expect(diffDocs(before, doc("Keep.")).changes).toEqual([
      { kind: "deleted", pos: 0, text: "A listing that raised no money", block: true, headingLevel: level },
      { kind: "deleted", pos: 0, text: "Removed paragraph.", block: true },
    ]);
  }
});

test("an added paragraph is highlighted and nothing is deleted", () => {
  const before = doc("One.", "Three.");
  const after = doc("One.", "Two is new.", "Three.");
  const { changes } = diffDocs(before, after);
  expect(added(after, changes)).toEqual(["Two is new."]);
  expect(deleted(changes)).toEqual([]);
});

test("a rewritten paragraph between unchanged ones compares word by word", () => {
  const before = doc("Intro.", "We shipped the feature in March after a long delay.", "Outro.");
  const after = doc("Intro.", "We shipped the feature in April.", "Outro.");
  const { changes } = diffDocs(before, after);
  expect(added(after, changes)).toEqual(["April"]);
  expect(deleted(changes)).toEqual(["March after a long delay"]);
});

test("two paragraphs merged into one: the second is shown removed and its words added", () => {
  const before = doc("First half.", "Second half.");
  const after = doc("First half. Second half.");
  const { changes } = diffDocs(before, after);
  expect(deleted(changes)).toEqual(["Second half."]);
  expect(added(after, changes)).toEqual(["Second half."]);
});

test("a second round of edits in a longer changed stretch keeps paragraphs apart", () => {
  const before = doc("First paragraph here.", "Second paragraph to remove.", "Third paragraph with a brown fox.", "Keep.");
  const after = doc("First paragraph there.", "Third paragraph with a red fox.", "Keep.");
  const { changes } = diffDocs(before, after);
  expect(deleted(changes).sort()).toEqual(["Second paragraph to remove.", "brown", "here"].sort());
  expect(added(after, changes).sort()).toEqual(["red", "there"]);
});

test("a paragraph rewritten from scratch is one removal and one addition", () => {
  const before = doc("Keep.", "Entirely different sentence about cats.", "Keep too.");
  const after = doc("Keep.", "Nothing shared whatsoever remains here.", "Keep too.");
  const { changes } = diffDocs(before, after);
  expect(deleted(changes)).toEqual(["Entirely different sentence about cats."]);
  expect(added(after, changes)).toEqual(["Nothing shared whatsoever remains here."]);
});

test("case and punctuation changes count", () => {
  const before = doc("hello world");
  const after = doc("Hello world!");
  const { changes } = diffDocs(before, after);
  expect(added(after, changes).sort()).toEqual(["!", "Hello"].sort());
  expect(deleted(changes)).toEqual(["hello"]);
});

test("emoji and accents keep offsets aligned with the document", () => {
  const before = doc("Café 😀 old end.");
  const after = doc("Café 😀 new end.");
  const { changes } = diffDocs(before, after);
  expect(added(after, changes)).toEqual(["new"]);
});

test("change regions list one position per paragraph, in order", () => {
  const before = doc("a b c", "d e f", "g h i");
  const after = doc("a X c", "d e f", "g Y Z");
  const { changes } = diffDocs(before, after);
  expect(changeRegions(after, changes)).toHaveLength(2);
});

test("a huge rewrite falls back instead of hanging", () => {
  const words = (seed: number) => Array.from({ length: 3000 }, (_, i) => "w" + ((i * seed) % 997)).join(" ");
  const started = Date.now();
  const { changes } = diffDocs(doc(words(7)), doc(words(11)));
  expect(changes.length).toBeGreaterThan(0);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("common pairs is a longest common subsequence", () => {
  expect(commonPairs(["a", "b", "c", "d"], ["a", "c", "x", "d"])).toEqual([[0, 0], [2, 1], [3, 3]]);
});

test("times are labelled with the day when it was not today", () => {
  const now = new Date(2026, 11, 1, 22, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).getTime();
  expect(whenLabel(at(1, 21), now)).toMatch(/^9:05\s?PM$/);
  expect(whenLabel(at(30 - 29, 9), now)).toMatch(/^9:05\s?AM$/);
  expect(whenLabel(new Date(2026, 10, 30, 9, 5).getTime(), now)).toMatch(/^yesterday 9:05\s?AM$/);
  expect(whenLabel(new Date(2026, 10, 20, 9, 5).getTime(), now)).toMatch(/^Nov 20, 9:05\s?AM$/);
});

const image = (src: string, alt = "") => schema.node("image", { src, alt });
const withImages = (...blocks: Node[]) => schema.node("doc", null, blocks);
const para = (text: string) => schema.node("paragraph", null, [schema.text(text)]);

test("a deleted image is one block change placed before what follows it", () => {
  const before = withImages(para("Keep one."), image("a.png", "A chart"), para("Keep two."));
  const after = withImages(para("Keep one."), para("Keep two."));
  const result = diffDocs(before, after);
  expect(result.changes).toEqual([{ kind: "deleted", pos: after.child(0).nodeSize, text: "A chart", block: true, image: { src: "a.png", alt: "A chart" } }]);
  expect(result.deleted).toBe(1);
});

test("an added image is marked whole", () => {
  const before = withImages(para("Keep one."), para("Keep two."));
  const after = withImages(para("Keep one."), image("a.png"), para("Keep two."));
  const start = after.child(0).nodeSize;
  expect(diffDocs(before, after).changes).toEqual([{ kind: "added", from: start, to: start + 1, block: true }]);
});

test("swapping one image for another is a deletion and an addition, an unchanged image is nothing", () => {
  const same = withImages(para("One."), image("a.png"));
  expect(diffDocs(same, same).changes).toEqual([]);
  const result = diffDocs(withImages(image("a.png")), withImages(image("b.png")));
  expect(result.changes.map(c => c.kind).sort()).toEqual(["added", "deleted"]);
});
