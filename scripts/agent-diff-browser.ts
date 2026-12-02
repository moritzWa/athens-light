import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

const directory = await mkdtemp(join(tmpdir(), "athens-agent-diff-"));
const file = join(directory, "note.md");
const filler = Array.from({ length: 40 }, (_, index) => `Filler paragraph ${index} with nothing to see.`).join("\n\n");
const original = `# Outline\n\nFirst paragraph here.\n\nSecond paragraph to remove.\n\nThird paragraph with a brown fox.\n\n${filler}\n\nLast paragraph.\n`;
const rewritten = original
  .replace("Second paragraph to remove.\n\n", "")
  .replace("brown fox", "red fox")
  .replace("Last paragraph.\n", "Last paragraph.\n\nBrand new idea.\n");

const state = (page: any) => page.evaluate(() => (window as any).__fixture);
const editor = (page: any, read: string) => page.evaluate(`(() => { const editor = document.querySelector('.ProseMirror').editor; return ${read}; })()`);
const texts = (page: any, selector: string) => page.locator(selector).allTextContents();
const button = (page: any) => page.locator("#changes-button");
const position = (page: any) => page.locator(".changes-position");

await writeFile(file, original);
const fixture = await browserFixture(original, directory, file);
try {
  const { page, errors } = fixture;
  await page.getByText("Last paragraph.").waitFor();
  assert.equal(await button(page).isVisible(), false, "Changes shown before anything changed outside");

  // Another program rewrites the file: the button appears, with word counts, and nothing is written back.
  await writeFile(file, rewritten);
  await button(page).waitFor({ timeout: 4000 });
  assert.equal((await button(page).textContent())?.replace(/\s+/g, " ").trim(), "Changes+4−5");
  assert.deepEqual((await state(page)).writes, []);
  assert.equal(await editor(page, "editor.can().undo()"), false);
  assert.equal(await page.locator(".agent-added, .agent-deleted, .agent-deleted-block").count(), 0, "marks drawn before the toggle is on");

  // Turning it on marks the words, makes the window read-only, and leaves the document alone.
  const before = await editor(page, "editor.getMarkdown()");
  await button(page).click();
  await page.locator(".agent-added").first().waitFor();
  assert.equal(await button(page).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await texts(page, ".agent-added"), ["red", "Brand new idea."]);
  assert.deepEqual(await texts(page, ".agent-deleted"), ["brown"]);
  assert.deepEqual(await texts(page, ".agent-deleted-block"), ["Second paragraph to remove."]);
  assert.equal(await editor(page, "editor.isEditable"), false);
  assert.equal(await editor(page, "editor.getMarkdown()"), before, "marking changed the document");
  assert.equal(await position(page).textContent(), "1 of 2");
  await page.getByText("Third paragraph with a").click();
  await page.keyboard.type("zzz");
  assert.equal(await editor(page, "editor.getMarkdown()"), before, "typed into the read-only view");
  assert.deepEqual((await state(page)).writes, []);

  // Next and previous change scroll to the other one.
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.keyboard.press("Alt+ArrowDown");
  assert.equal(await position(page).textContent(), "2 of 2");
  await page.waitForFunction(() => window.scrollY > 500);
  await page.keyboard.press("Alt+ArrowUp");
  assert.equal(await position(page).textContent(), "1 of 2");
  await page.waitForFunction(() => window.scrollY < 100);

  // A second write soon after belongs to the same edit, and the open view follows it.
  await writeFile(file, rewritten.replace("First paragraph here.", "First paragraph there."));
  await page.waitForFunction(() => document.querySelectorAll(".agent-deleted").length === 2, null, { timeout: 4000 });
  assert.deepEqual(await texts(page, ".agent-added"), ["there", "red", "Brand new idea."]);
  assert.deepEqual(await texts(page, ".agent-deleted-block"), ["Second paragraph to remove."]);
  assert.equal(await editor(page, "editor.isEditable"), false, "reload made the view editable");
  assert.equal(await position(page).textContent(), "1 of 3");

  // Escape closes it: the text is editable and unmarked again.
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".agent-added, .agent-deleted, .agent-deleted-block").count(), 0);
  assert.equal(await editor(page, "editor.isEditable"), true);
  assert.equal(await button(page).getAttribute("aria-pressed"), "false");
  assert.deepEqual((await state(page)).writes, [], "closing the view wrote the file");

  // The shortcut opens it again, and an edit still waiting to be saved is saved first.
  await page.getByText("Last paragraph.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Mine.");
  await page.keyboard.press("Meta+Shift+D");
  await page.locator(".agent-added").first().waitFor();
  assert((await state(page)).disk.includes("Last paragraph. Mine."), "pending edit was not saved before the view opened");
  assert((await texts(page, ".agent-added")).includes("Mine."));
  assert(!(await state(page)).disk.includes("Second paragraph to remove."));
  await page.keyboard.press("Meta+Shift+D");
  assert.equal(await page.locator(".agent-added").count(), 0);
  assert.equal(await editor(page, "editor.isEditable"), true);

  // The view never saves or conflicts.
  assert.equal(await page.locator("#external-conflict").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Agent diff E2E passed: toggle, marks, read-only view, navigation, burst merge, shortcut, flush before open.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
