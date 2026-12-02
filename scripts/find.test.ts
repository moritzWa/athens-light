import { expect, test } from "bun:test";
import { Schema } from "@tiptap/pm/model";
import { findMatches } from "../src/find";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "inline*", group: "block" },
    text: { group: "inline" },
    hard_break: { inline: true, group: "inline", selectable: false },
  },
  marks: { strong: {}, em: {} },
});
const doc = (...paragraphs: any[][]) => schema.node("doc", null, paragraphs.map(content => schema.node("paragraph", null, content)));
const text = (value: string, ...mark: string[]) => schema.text(value, mark.map(name => schema.marks[name].create()));
const slice = (node: any, range: { from: number; to: number }) => node.textBetween(range.from, range.to);

test("matches ignore case unless asked", () => {
  const node = doc([text("Cat cat CAT")]);
  expect(findMatches(node, "cat", false).length).toBe(3);
  expect(findMatches(node, "cat", true).length).toBe(1);
  expect(findMatches(node, "", false)).toEqual([]);
});

test("positions line up with the document across paragraphs and marks", () => {
  const node = doc([text("The "), text("quick", "strong"), text(" fox")], [text("quick again")]);
  const found = findMatches(node, "quick", false);
  expect(found.map(range => slice(node, range))).toEqual(["quick", "quick"]);
  expect(found[0]).toEqual({ from: 5, to: 10 });
});

test("a match can run across a mark boundary", () => {
  const node = doc([text("hel"), text("lo wor", "em"), text("ld")]);
  const [match] = findMatches(node, "llo wo", false);
  expect(slice(node, match)).toBe("llo wo");
  expect(findMatches(node, "o wo", false).length).toBe(1);
});

test("matches do not overlap and never cross blocks or inline objects", () => {
  expect(findMatches(doc([text("aaaa")]), "aa", false).length).toBe(2);
  expect(findMatches(doc([text("ab")], [text("cd")]), "bc", false)).toEqual([]);
  const withBreak = doc([text("ab"), schema.node("hard_break"), text("cd")]);
  expect(findMatches(withBreak, "bc", false)).toEqual([]);
  expect(slice(withBreak, findMatches(withBreak, "cd", false)[0])).toBe("cd");
});
