import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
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
  const minimap = page.getByRole("navigation", { name: "Changes overview" });
  await minimap.locator("button").first().waitFor();
  assert.equal(await minimap.locator(".diff-minimap-added").count(), 2);
  assert.equal(await minimap.locator(".diff-minimap-deleted").count(), 2);
  const geometry = await page.evaluate(() => {
    const map = document.querySelector(".diff-minimap")!.getBoundingClientRect();
    const essay = document.querySelector(".ProseMirror")!.getBoundingClientRect();
    const canvas = document.querySelector(".diff-minimap canvas") as HTMLCanvasElement;
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    return { separate: essay.right < map.left, fits: map.bottom < innerHeight, painted: pixels.some(v => v > 0) };
  });
  assert.deepEqual(geometry, { separate: true, fits: true, painted: true });
  if (process.env.DIFF_SCREENSHOT) await page.screenshot({ path: process.env.DIFF_SCREENSHOT });
  await minimap.locator(".diff-minimap-added").last().click();
  await page.waitForFunction(() => window.scrollY > 500);
  assert.equal(await position(page).textContent(), "2 of 2");
  await minimap.locator(".diff-minimap-deleted").first().click();
  await page.waitForFunction(() => window.scrollY < 100);
  assert.equal(await position(page).textContent(), "1 of 2");
  // Dragging the overview follows the essay, while the viewport indicator tracks scrolling.
  const mapBox = (await minimap.boundingBox())!;
  const changeBox = (await minimap.locator(".diff-minimap-deleted").first().boundingBox())!;
  await page.mouse.move(changeBox.x + changeBox.width / 2, changeBox.y + changeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(mapBox.x + mapBox.width - 4, mapBox.y + mapBox.height - 5, { steps: 5 });
  await page.mouse.up();
  assert(await page.evaluate(() => window.scrollY > 500));
  await page.waitForFunction(() => parseFloat((document.querySelector(".diff-minimap-viewport") as HTMLElement).style.top) > 0);
  await minimap.locator(".diff-minimap-deleted").first().click();
  await page.waitForFunction(() => window.scrollY < 100);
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
  await page.waitForFunction(() => document.querySelectorAll(".diff-minimap button").length === 6);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => {
    const map = document.querySelector(".diff-minimap")!.getBoundingClientRect();
    return map.bottom <= innerHeight && document.querySelector(".ProseMirror")!.getBoundingClientRect().right < map.left;
  });
  await page.setViewportSize({ width: 820, height: 920 });
  await page.emulateMedia({ colorScheme: "light" });

  // Escape closes it: the text is editable and unmarked again.
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".agent-added, .agent-deleted, .agent-deleted-block").count(), 0);
  assert.equal(await minimap.isVisible(), false);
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

  // The edit is remembered: after a restart the button is back and shows the same changes.
  const url = page.url();
  const stored = () => page.evaluate((file: string) => JSON.parse(localStorage.getItem("history-index:" + file)!), file);
  assert.equal((await stored()).entries.length, 1);
  await page.reload();
  await page.locator(".ProseMirror").waitFor();
  await button(page).waitFor({ timeout: 4000 });
  await button(page).click();
  await page.locator(".agent-added").first().waitFor();
  assert.deepEqual(await texts(page, ".agent-added"), ["there", "red", "Mine.", "Brand new idea."]);
  assert.deepEqual(await texts(page, ".agent-deleted-block"), ["Second paragraph to remove."]);
  await page.keyboard.press("Escape");
  assert.equal((await stored()).entries.length, 1, "reopening the file recorded an outside edit that was the app's own");

  // A change made while the app was closed becomes an edit, and the menu reaches back to the earlier one.
  await page.goto("about:blank");
  await writeFile(file, (await readFile(file, "utf8")).replace("Brand new idea.", "Brand new idea, edited while closed."));
  await page.goto(url);
  await page.locator(".ProseMirror").waitFor();
  await button(page).waitFor({ timeout: 4000 });
  assert.equal((await stored()).entries.length, 2);
  const more = page.locator("#changes-more");
  await more.waitFor();
  // A name given on purpose (an agent ran `athens-light history name`) wins over the model's. The model is never asked about that edit.
  const ids = (await stored()).entries.map((e: any) => e.at.toString(36) + "-" + e.before.slice(0, 8));
  await page.evaluate(({ file, id }) => localStorage.setItem("history-names:" + file, JSON.stringify({ [id]: { name: "Rewrote the opening, by agent", by: "opencode" } })), { file, id: ids[1] });
  await more.click();
  const rows = page.locator("#changes-menu button[role=menuitemradio]");
  await rows.nth(1).locator(".changes-stat").getByText("+5").waitFor();
  assert.equal(await rows.count(), 2);
  assert.match((await rows.nth(0).locator(".changes-stat").textContent())!, /\+3\s*−0/);
  assert.match((await rows.nth(1).locator(".changes-stat").textContent())!, /\+5\s*−6/);
  assert.equal(await rows.nth(0).getAttribute("aria-checked"), "true");

  // Edits get a name. Without a model it says how many words went and came; the model's name is kept.
  const names = page.locator("#changes-menu .changes-name");
  const named = () => page.waitForFunction(() => [...document.querySelectorAll("#changes-menu .changes-name")].every(n => !n.classList.contains("changes-pending")));
  await named();
  assert.match((await names.nth(0).textContent())!, /added|deleted/i);
  assert.equal((await stored()).entries[0].title, undefined, "a local summary was stored as the name");
  assert.equal(await page.locator("#changes-menu .changes-name").nth(1).textContent(), "Rewrote the opening, by agent");
  assert.equal(await page.locator("#changes-menu .changes-name").nth(1).getAttribute("title"), "Named by opencode");
  assert.equal((await state(page)).titleRequests.length, 1, "the model was asked about an edit that has an explicit name");
  await page.keyboard.press("Escape");
  await page.addInitScript(() => { const wait = setInterval(() => { if ((window as any).__fixture) { (window as any).__fixture.titleReply = "Added acquisition stories"; clearInterval(wait); } }, 1); });
  await page.evaluate(file => {
    const key = "history-index:" + file;
    const index = JSON.parse(localStorage.getItem(key)!);
    for (const e of index.entries) if (e.summary) delete e.summary.nameRetryAt;
    localStorage.setItem(key, JSON.stringify(index));
  }, file);
  await page.reload();
  await button(page).waitFor();
  await more.click();
  await page.waitForFunction(() => document.querySelector("#changes-menu .changes-name")?.textContent === "Added acquisition stories");
  await named();
  assert.equal((await stored()).entries[0].title, "Added acquisition stories");
  assert.equal((await stored()).entries[1].title, undefined, "the model named an edit that has an explicit name");
  assert.equal(await names.nth(1).textContent(), "Rewrote the opening, by agent");
  assert((await state(page)).titleRequests[0].includes("\n+ ") || (await state(page)).titleRequests[0].startsWith("+ ") || (await state(page)).titleRequests[0].startsWith("- "), "the model was not given the removed and added lines");
  const asked = (await state(page)).titleRequests.length;
  await page.keyboard.press("Escape");
  await more.click();
  await named();
  assert.equal((await names.nth(0).textContent()), "Added acquisition stories");
  assert.equal((await state(page)).titleRequests.length, asked, "a named edit was named again");

  // The history can be exported: every version, oldest first, each named after the edit that led to it.
  await page.locator("#changes-menu .changes-export").click();
  await page.waitForFunction(() => (window as any).__fixture.exports.length === 1);
  const exported = (await state(page)).exports[0];
  assert.equal(exported.fileName, "note.md");
  assert.equal(exported.versions.length, 3);
  assert.equal(exported.versions[0].message, "Version before the first recorded edit");
  assert.equal(exported.versions[1].message, "Rewrote the opening, by agent");
  assert.equal(exported.versions[2].message, "Added acquisition stories");
  assert.equal(exported.versions[2].text, await readFile(file, "utf8"));
  assert.equal(await page.locator("#changes-menu").isVisible(), false);
  await more.click();
  await rows.nth(0).waitFor();
  await rows.nth(0).click();
  await page.locator(".agent-added").first().waitFor();
  assert.deepEqual(await texts(page, ".agent-added"), [", edited while closed"]);
  assert.match((await page.locator(".changes-since").textContent())!, /^since \d/);
  assert.equal(await page.locator("#changes-menu").isVisible(), false);

  // Choosing the older edit while the view is open redraws it from that point.
  await more.click();
  await rows.nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll(".agent-deleted-block").length === 1);
  assert.deepEqual(await texts(page, ".agent-added"), ["there", "red", "Mine.", "Brand new idea, edited while closed."]);
  await more.click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#changes-menu").isVisible(), false);
  assert.equal(await page.locator(".agent-added").count() > 0, true, "Escape closed the view as well as the menu");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".agent-added").count(), 0);

  // A day later the button is gone.
  await page.addInitScript(() => {
    const real = Date.now;
    Date.now = () => real.call(Date) + 25 * 60 * 60 * 1000;
  });
  await page.reload();
  await page.locator(".ProseMirror").waitFor();
  await page.waitForTimeout(800);
  assert.equal(await page.locator("#changes").isVisible(), false);

  // The view never saves or conflicts.
  assert.equal(await page.locator("#external-conflict").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Agent diff E2E passed: toggle, marks, read-only view, navigation, burst merge, shortcut, flush before open, history across restarts, edits while closed, earlier edits menu, expiry.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
