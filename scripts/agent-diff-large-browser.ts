import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

// A long essay: loading it and comparing it with an earlier version must stay quick, and the markdown
// that loading is made faster for (task lists, tables, comments, footnotes) must still be read right.
const directory = await mkdtemp(join(tmpdir(), "athens-agent-diff-large-"));
const file = join(directory, "long.md");
const words = "the quick brown fox jumps over a lazy dog while another reader thinks about acquisitions and history".split(" ");
const paragraph = (n: number) => Array.from({ length: 40 }, (_, i) => words[(n * 7 + i * 3) % words.length] + (i === 20 ? " n" + n : "")).join(" ") + ".";
const body = (edit: boolean) => Array.from({ length: 1000 }, (_, n) => {
  if (n === 100) return "- [ ] open task\n- [x] done task";
  if (n === 200) return "| a | b |\n| --- | --- |\n| 1 | 2 |";
  if (n === 300) return "Plain Markdown<!-- This inline note stays. --> still works.\n\n<!-- comment: Keep this note. -->";
  if (n === 400) return "A line with a note.[^1]";
  if (edit && n % 100 === 50) return "Rewritten paragraph " + n + " about stories.";
  return paragraph(n);
}).join("\n\n") + "\n\n[^1]: The note.\n";
const original = body(false);
await writeFile(file, original);
const fixture = await browserFixture(original, directory, file);
try {
  const { page, errors } = fixture;
  const markdown = await page.evaluate(() => (document.querySelector(".ProseMirror") as any).editor.getMarkdown());
  assert.match(markdown, /- \[ \] open task\n- \[x\] done task/);
  assert.match(markdown, /\|\s*a\s*\|\s*b\s*\|/);
  assert.match(markdown, /<!-- This inline note stays\. -->/);
  assert.match(markdown, /<!-- comment: Keep this note\. -->/);
  assert.match(markdown, /\[\^1\]: The note\./);
  assert.equal(await page.locator("ul[data-type=taskList] li").count(), 2);
  assert.equal(await page.locator("table").count(), 1);

  await writeFile(file, body(true));
  const started = Date.now();
  await page.locator("#changes-button").waitFor({ timeout: 20000 });
  await page.locator("#changes-button").click();
  await page.locator(".changes-position").filter({ hasText: "of" }).waitFor({ timeout: 20000 });
  const took = Date.now() - started;
  console.log("changes opened after", took, "ms");
  assert(took < 6000, "the Changes view took " + took + "ms to open on a long essay");
  assert.equal(await page.locator(".agent-deleted-block").count(), 10);
  assert.deepEqual(errors, []);
  console.log("Agent diff large-document E2E passed: long essay loads with tasks, table, comment and footnote intact, and Changes opens quickly.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
