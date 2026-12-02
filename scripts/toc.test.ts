import { expect, test } from "bun:test";
import { Schema } from "@tiptap/pm/model";
import { activeHeading, depths, headings } from "../src/toc";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block" },
    heading: { content: "inline*", group: "block", attrs: { level: { default: 1 } } },
    blockquote: { content: "block+", group: "block" },
    text: { group: "inline" },
  },
});
const heading = (level: number, text: string) => schema.node("heading", { level }, text ? [schema.text(text)] : []);
const paragraph = (text: string) => schema.node("paragraph", null, [schema.text(text)]);

test("lists headings in order with their level and where they start", () => {
  const doc = schema.node("doc", null, [heading(1, "Title"), paragraph("Intro"), heading(2, "Part one"), paragraph("Body")]);
  const found = headings(doc);
  expect(found.map(({ level, text }) => [level, text])).toEqual([[1, "Title"], [2, "Part one"]]);
  expect(doc.nodeAt(found[1].pos)?.textContent).toBe("Part one");
});

test("skips empty headings and finds those inside other blocks", () => {
  const doc = schema.node("doc", null, [heading(2, "  "), schema.node("blockquote", null, [heading(3, "Quoted")]), heading(2, "")]);
  expect(headings(doc).map(item => item.text)).toEqual(["Quoted"]);
});

test("indents from the shallowest level present", () => {
  const found = [{ pos: 0, level: 2, text: "a" }, { pos: 5, level: 3, text: "b" }, { pos: 9, level: 4, text: "c" }, { pos: 12, level: 2, text: "d" }];
  expect(depths(found)).toEqual([0, 1, 2, 0]);
});

test("the current section is the last heading that has reached the reading line", () => {
  expect(activeHeading([-400, -50, 120, 600], 200)).toBe(2);
  expect(activeHeading([-400, -50, 120, 600], -100)).toBe(0);
  expect(activeHeading([300, 900], 200)).toBe(0);
  expect(activeHeading([-10, 20, 30], 1000)).toBe(2);
});
