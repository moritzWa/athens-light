import assert from "node:assert/strict";
import { browserFixture, openContextToolbar } from "./browser-fixture";

const source = [
  "Before.",
  "",
  '![Plain](assets/plain.png)',
  "",
  '![Captioned](assets/picture.png "A \\"quoted\\" caption with a \\\\ backslash")',
  "",
  "*An italic paragraph after an image stays a paragraph.*",
].join("\n");
const { page, errors, close } = await browserFixture(source);
try {
  await page.evaluate(() => document.documentElement.style.setProperty("--font-size", "12pt"));
  await page.waitForFunction(() => document.querySelectorAll(".document-image img").length === 2);
  const images = page.locator(".document-image");
  assert.equal(await page.locator(".image-caption").count(), 1, "only the titled image has a caption");
  assert.equal(await images.first().locator(".image-caption").count(), 0, "no caption element without a title");
  const caption = images.last().locator(".image-caption");
  assert.equal(await caption.textContent(), 'A "quoted" caption with a \\ backslash');
  assert.equal(await images.last().locator("img").getAttribute("title"), null, "the title is not also a hover tooltip");
  assert.equal(await page.locator(".ProseMirror > p").last().evaluate(element => element.querySelector("em") !== null), true);
  const style = await caption.evaluate(element => { const css = getComputedStyle(element); return { size: parseFloat(css.fontSize), muted: css.color, width: element.getBoundingClientRect().width }; });
  const imageBox = (await images.last().locator("img").boundingBox())!;
  assert(style.size < parseFloat(await page.evaluate(() => getComputedStyle(document.querySelector(".ProseMirror p")!).fontSize)), "caption is smaller than body text");
  assert(Math.abs(style.width - imageBox.width) < 1, "caption wraps within the image width");
  await page.waitForTimeout(450);
  assert.equal(await page.evaluate(() => (window as any).__fixture.writes.length), 0, "rendering captions scheduled a save");

  // Editing the caption writes the title back to Markdown.
  await caption.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type('New "caption" here');
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => (window as any).__fixture.disk.includes('![Captioned](assets/picture.png "New \\"caption\\" here")'));
  assert.equal(await images.last().locator(".image-caption").textContent(), 'New "caption" here');
  assert(await page.evaluate(() => (window as any).__fixture.disk.includes("![Plain](assets/plain.png)\n")));

  // Clearing the caption removes the title.
  await images.last().locator(".image-caption").click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !(window as any).__fixture.disk.includes('"New'));
  assert(await page.evaluate(() => (window as any).__fixture.disk.includes("![Captioned](assets/picture.png)")));
  assert.equal(await page.locator(".image-caption").count(), 0);

  // Escape cancels an edit.
  await images.first().click();
  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.keyboard.type("Draft");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  assert.equal(await page.locator(".image-caption").count(), 0);
  assert(await page.evaluate(() => !(window as any).__fixture.disk.includes("Draft")));

  // The Caption button adds one to an image that has none.
  await images.first().click();
  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.keyboard.type("Added by button");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => (window as any).__fixture.disk.includes('![Plain](assets/plain.png "Added by button")'));
  assert.equal(await page.evaluate(() => (document.querySelector(".ProseMirror") as any).editor.state.selection.node?.type.name), "image");

  // The Insert image dialog has a Caption field.
  await page.locator(".ProseMirror > p").first().click();
  await openContextToolbar(page);
  await page.getByRole("toolbar").getByRole("button", { name: "Image", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Insert image", exact: true });
  await dialog.getByRole("textbox", { name: "Image URL or path", exact: true }).fill("assets/new.png");
  await dialog.getByRole("textbox", { name: "Alternative text", exact: true }).fill("New");
  await dialog.getByRole("textbox", { name: "Caption", exact: true }).fill("Dialog caption");
  await dialog.getByRole("button", { name: "Insert", exact: true }).click();
  await page.waitForFunction(() => (window as any).__fixture.disk.includes('![New](assets/new.png "Dialog caption")'));
  assert.deepEqual(errors, []);
  console.log("Image caption browser check passed: render from title, none without, round trip with escapes, inline edit, clear, cancel, Caption button and dialog field.");
} finally { await close(); }
