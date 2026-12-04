import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

const directory = await mkdtemp(join(tmpdir(), "athens-agent-diff-image-"));
const file = join(directory, "note.md");
const svg = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100" fill="#e8e8ed"/><text x="20" y="56" font-size="18">${label}</text></svg>`;
const original = "Before the image.\n\n![First chart](assets/first.svg)\n\nBetween.\n\n![Second chart](assets/second.svg)\n\nAfter the images.\n";
const rewritten = "Before the image.\n\nBetween.\n\n![Second chart](assets/second.svg)\n\n![Third chart](assets/third.svg)\n\nAfter the images.\n";

const texts = (page: any, selector: string) => page.locator(selector).allTextContents();
const button = (page: any) => page.locator("#changes-button");

await mkdir(join(directory, "assets"));
await writeFile(join(directory, "assets", "first.svg"), svg("First"));
await writeFile(join(directory, "assets", "second.svg"), svg("Second"));
await writeFile(join(directory, "assets", "third.svg"), svg("Third"));
await writeFile(file, original);
const fixture = await browserFixture(original, directory, file);
try {
  const { page, errors } = fixture;
  await page.getByText("After the images.").waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".document-image").length === 2);

  // Another program deletes one image and adds another: the button counts both.
  await writeFile(file, rewritten);
  await button(page).waitFor({ timeout: 4000 });
  assert.equal((await button(page).textContent())?.replace(/\s+/g, " ").trim(), "Changes+1−1");

  await button(page).click();
  await page.locator(".agent-deleted-image").waitFor();
  assert.equal(await page.locator(".agent-deleted-image img").getAttribute("alt"), "First chart");
  await page.waitForFunction(() => (document.querySelector(".agent-deleted-image img") as HTMLImageElement)?.naturalWidth > 0);
  assert.equal(await page.locator(".document-image.agent-added-image").count(), 1, "the new image is not marked");
  assert.equal(await page.locator(".document-image.agent-added-image img").getAttribute("alt"), "Third chart");
  assert.equal(await page.locator(".document-image").count(), 2, "an unchanged image was marked or lost");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".agent-deleted-image, .agent-added-image").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Agent diff image E2E passed: removed image drawn faded in place, added image outlined, counts.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
