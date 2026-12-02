import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { browserFixture } from "./browser-fixture";

const filler = Array.from({ length: 40 }, (_, index) => `Filler paragraph ${index} with nothing to see.`).join("\n\n");
const source = `# Notes\n\nThe quick brown fox. Fox again, and FOX once more.\n\n${filler}\n\nA last **fo**x at the very end.\n`;
const { page, errors, close } = await browserFixture(source);
const bar = page.getByRole("search", { name: "Find in document" });
const input = bar.getByRole("textbox", { name: "Find in page" });
const count = bar.locator(".find-count");
const matches = () => page.locator(".find-match").allTextContents();
const current = () => page.locator(".find-current").allTextContents();

try {
  assert.equal(await bar.isVisible(), false, "find bar open before it is asked for");

  await page.locator(".ProseMirror p").first().click();
  await page.keyboard.press("ControlOrMeta+ArrowUp");
  await page.keyboard.press("Meta+f");
  await bar.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.className), "find-input");

  await page.keyboard.type("fox");
  assert.equal(await count.textContent(), "1/4");
  // The last one is split in two by the bold "fo".
  assert.deepEqual(await matches(), ["fox", "Fox", "FOX", "fo", "x"], "matches ignore case");
  assert.deepEqual(await current(), ["fox"]);

  // Enter and Shift+Enter move between matches and wrap around.
  await page.keyboard.press("Enter");
  assert.equal(await count.textContent(), "2/4");
  assert.deepEqual(await current(), ["Fox"]);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  assert.equal(await count.textContent(), "4/4");
  await page.keyboard.press("Enter");
  assert.equal(await count.textContent(), "1/4");

  // The last match is far down the page; moving to it scrolls it into view.
  await page.keyboard.press("Shift+Enter");
  assert.equal(await current().then(list => list.join("")), "fox");
  const box = await page.locator(".find-current").first().boundingBox();
  assert(box && box.y > 38 && box.y + box.height < 920, "current match is not on screen");
  assert(await page.evaluate(() => window.scrollY) > 0, "page did not scroll to the match");
  await page.keyboard.press("Meta+g");
  assert.equal(await count.textContent(), "1/4");
  await page.keyboard.press("Meta+Shift+g");
  assert.equal(await count.textContent(), "4/4");

  // Match case.
  await bar.getByRole("button", { name: "Match case" }).click();
  assert.equal(await count.textContent(), "1/2");
  assert.deepEqual(await matches(), ["fox", "fo", "x"]);
  await bar.getByRole("button", { name: "Match case" }).click();

  // Nothing found.
  await input.fill("zebra");
  assert.equal(await count.textContent(), "No results");
  assert.equal((await matches()).length, 0);
  assert.equal(await bar.getByRole("button", { name: /Next match/ }).isDisabled(), true);

  // Finding never changes the file.
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => (window as any).__fixture.writes.length), 0, "finding wrote the file");

  // Editing the document updates the matches.
  await input.fill("quick");
  assert.equal(await count.textContent(), "1/1");
  await page.locator(".ProseMirror p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" quick");
  assert.equal(await count.textContent(), "1/2");

  // Escape closes the bar, clears the marks and leaves the selection on the match.
  await page.keyboard.press("Meta+f");
  await page.keyboard.press("Escape");
  assert.equal(await bar.isVisible(), false);
  assert.equal((await matches()).length, 0);
  await page.waitForFunction(() => document.activeElement?.closest(".ProseMirror") && window.getSelection()?.toString() === "quick");

  // Opening with a selection searches for it.
  await page.keyboard.press("Meta+f");
  assert.equal(await input.inputValue(), "quick");
  await page.keyboard.press("Escape");

  // Closing with the button works too.
  await page.keyboard.press("Meta+f");
  await bar.getByRole("button", { name: /Close/ }).click();
  assert.equal(await bar.isVisible(), false);

  const shots = process.env.FIND_SCREENSHOTS;
  if (shots) {
    await mkdir(shots, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("Meta+f");
    await page.keyboard.type("fox");
    await page.screenshot({ path: `${shots}/find-light.png`, clip: { x: 0, y: 0, width: 820, height: 260 } });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${shots}/find-dark.png`, clip: { x: 0, y: 0, width: 820, height: 260 } });
  }

  assert.deepEqual(errors, []);
  console.log("find browser test passed");
} finally {
  await close();
}
