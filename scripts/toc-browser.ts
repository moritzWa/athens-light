import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { browserFixture } from "./browser-fixture";

const filler = (name: string) => Array.from({ length: 14 }, (_, index) => `${name} paragraph ${index} with nothing to see.`).join("\n\n");
const source = `# Office Space\n\nIntro paragraph.\n\n## Landlord\n\n${filler("Landlord")}\n\n### Contacts\n\n${filler("Contacts")}\n\n## Utilities and services\n\n${filler("Utilities")}\n\n## Vendors\n\n${filler("Vendors")}\n\n## To fill in\n\nShort ending.\n`;
const { page, errors, close } = await browserFixture(source);
const toc = page.getByRole("navigation", { name: "Table of contents" });
const items = toc.getByRole("button");
const current = () => toc.locator(".toc-item.current").allTextContents();
// The open card covers the ticks, so Playwright's own hover check would refuse to hover them again.
const hoverTicks = async () => {
  const box = (await toc.locator(".toc-ticks").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};
// Smooth scrolling takes a moment to start, so settled means unmoved for ten frames in a row.
const settled = () => page.waitForFunction(() => {
  const state = window as any;
  state.__still = state.__y === window.scrollY ? (state.__still ?? 0) + 1 : 0;
  state.__y = window.scrollY;
  return state.__still >= 10;
}, undefined, { polling: "raf" });

try {
  await toc.waitFor();
  assert.deepEqual(await items.allTextContents(), ["Office Space", "Landlord", "Contacts", "Utilities and services", "Vendors", "To fill in"]);
  assert.equal(await toc.locator(".toc-tick").count(), 6, "one tick per heading");
  assert.deepEqual(await current(), ["Office Space"]);

  // It sits in the left margin, clear of the text.
  const box = await toc.locator(".toc-ticks").boundingBox();
  const text = await page.locator(".ProseMirror p").first().boundingBox();
  assert(box && text && box.x + box.width < text.x, "ticks overlap the text");
  assert.equal(await toc.locator(".toc-card").evaluate(card => getComputedStyle(card).opacity), "0", "card open before hover");

  // Hovering opens the card; sub-headings are indented under their parents.
  await hoverTicks();
  await page.waitForTimeout(200);
  assert.equal(await toc.locator(".toc-card").evaluate(card => getComputedStyle(card).opacity), "1");
  const indent = async (name: string) => items.filter({ hasText: name }).first().evaluate(item => parseFloat(getComputedStyle(item).paddingLeft));
  assert((await indent("Contacts")) > (await indent("Landlord")), "sub-heading is not indented");
  assert.equal(await indent("Landlord"), await indent("Vendors"));

  // Clicking scrolls the page to the section, smoothly, and leaves the file alone.
  await items.filter({ hasText: "Vendors" }).click();
  await page.waitForTimeout(40);
  const during = await page.evaluate(() => window.scrollY);
  await settled();
  const after = await page.evaluate(() => window.scrollY);
  assert(after > during, "page jumped instead of scrolling");
  const top = await page.getByRole("heading", { name: "Vendors" }).evaluate(heading => heading.getBoundingClientRect().top);
  assert(top > 38 && top < 160, `heading ended at ${top}`);
  assert.deepEqual(await current(), ["Vendors"]);
  await page.locator(".toc-flash").waitFor({ state: "detached" });
  assert.equal(await toc.locator(".toc-item[aria-current]").count(), 1);

  // Scrolling by hand moves the current section.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => document.querySelector(".toc-item.current")?.textContent === "Office Space");
  await page.getByRole("heading", { name: "Contacts" }).evaluate(heading => window.scrollBy(0, heading.getBoundingClientRect().top - 100));
  await page.waitForFunction(() => document.querySelector(".toc-item.current")?.textContent === "Contacts");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(() => document.querySelector(".toc-item.current")?.textContent === "To fill in");

  // Editing headings updates the outline.
  await page.getByRole("heading", { name: "Vendors" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and more");
  await items.filter({ hasText: "Vendors and more" }).waitFor();
  await page.evaluate(() => (document.querySelector(".ProseMirror") as any).editor.commands.focus("end"));
  await page.keyboard.press("Enter");
  await page.keyboard.type("### Fresh");
  await items.filter({ hasText: "Fresh" }).waitFor();
  assert.deepEqual(await items.allTextContents(), ["Office Space", "Landlord", "Contacts", "Utilities and services", "Vendors and more", "To fill in", "Fresh"]);

  const shots = process.env.TOC_SCREENSHOTS;
  if (shots) {
    await mkdir(shots, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 700));
    await page.waitForTimeout(300);
    await page.mouse.move(400, 400);
    await page.screenshot({ path: `${shots}/toc-collapsed-light.png` });
    await hoverTicks();
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${shots}/toc-open-light.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${shots}/toc-open-dark.png` });
  }

  assert.deepEqual(errors, []);
  console.log("toc browser test passed");
} finally {
  await close();
}
