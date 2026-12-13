import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

const directory = await mkdtemp(join(tmpdir(), "athens-diff-presentation-"));
const file = join(directory, "A very long essay filename that should never overlap the change navigation.md");
const heading = "## A listing that raised no money";
const body = Array.from({ length: 350 }, (_, n) => `Paragraph ${n}. Investment bankers had spent years pitching a public offering. The company chose a direct listing instead. `.repeat(3)).join("\n\n");
const original = `# Outline\n\n${heading}\n\n${body}\n`;
const rewritten = original.replace(heading + "\n\n", "").replaceAll("a public offering", "an initial public offering");
await writeFile(file, original);
const fixture = await browserFixture(original, directory, file);
try {
  const { page, errors } = fixture;
  await writeFile(file, rewritten);
  await page.locator("#changes-button").waitFor({ timeout: 10000 });
  await page.locator("#changes-button").click();
  const removed = page.locator("h2.agent-deleted-block");
  await removed.waitFor();
  assert.equal(await removed.textContent(), "A listing that raised no money");
  const headingStyle = await removed.evaluate(el => {
    const heading = getComputedStyle(el), paragraph = getComputedStyle(document.querySelector(".ProseMirror p")!);
    return { larger: parseFloat(heading.fontSize) > parseFloat(paragraph.fontSize), bold: Number(heading.fontWeight) >= 600, struck: heading.textDecorationLine.includes("line-through") };
  });
  assert.deepEqual(headingStyle, { larger: true, bold: true, struck: true });
  await page.locator(".diff-minimap-marks button").first().waitFor();
  const marker = page.locator(".diff-minimap-viewport");
  assert(await marker.evaluate(el => el.getBoundingClientRect().height >= 18));
  assert.equal(await page.locator(".diff-minimap canvas").evaluate(el => Number(getComputedStyle(el).opacity)), 0.35);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => parseFloat((document.querySelector(".diff-minimap-viewport") as HTMLElement).style.top) < 1);
  const oldTop = await marker.evaluate(el => el.getBoundingClientRect().top);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
  try {
    await page.waitForFunction(top => document.querySelector(".diff-minimap-viewport")!.getBoundingClientRect().top > top + 30, oldTop);
  } catch (error) {
    console.error(await page.evaluate(() => ({ scroll: scrollY, body: document.body.scrollHeight, map: document.querySelector(".diff-minimap")!.outerHTML.slice(-1000), marker: document.querySelector(".diff-minimap-viewport")!.getBoundingClientRect().toJSON() })), { oldTop });
    throw error;
  }
  const within = await marker.evaluate(el => {
    const mark = el.getBoundingClientRect(), map = el.parentElement!.getBoundingClientRect();
    return mark.top >= map.top && mark.bottom <= map.bottom;
  });
  assert(within);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1100, 820, 640]) {
      await page.setViewportSize({ width, height: 920 });
      // The commit action takes another 82px of header space.
      for (const commit of [false, true]) {
        await page.locator("#titlebar").evaluate((el, commit) => el.classList.toggle("can-commit", commit), commit);
        const geometry = await page.evaluate(() => {
          const title = document.querySelector("#title")!.getBoundingClientRect();
          const actions = document.querySelector("#changes")!.getBoundingClientRect();
          return { separate: title.right + 8 <= actions.left, clearOfTrafficLights: title.left >= 78 };
        });
        assert.deepEqual(geometry, { separate: true, clearOfTrafficLights: true }, `${colorScheme}, width ${width}, commit ${commit}`);
      }
    }
  }
  await page.locator("#titlebar").evaluate(el => el.classList.remove("can-commit"));
  await page.setViewportSize({ width: 1100, height: 920 });
  await page.locator("#title").click();
  const inputRight = await page.locator("#title-input").evaluate(el => el.getBoundingClientRect().right);
  const actionsLeft = await page.locator("#changes").evaluate(el => el.getBoundingClientRect().left);
  assert(inputRight < actionsLeft, "rename input overlaps Changes");
  await page.keyboard.press("Escape");
  if (await page.locator("#changes-button").getAttribute("aria-pressed") === "true") await page.locator("#changes-button").click();
  assert.equal(await page.locator(".diff-minimap").count(), 0);
  assert.equal(await page.locator("h2.agent-deleted-block").count(), 0);
  assert.equal(await page.evaluate(() => (document.querySelector(".ProseMirror") as any).editor.getMarkdown().includes("A listing that raised no money")), false);
  assert.deepEqual(errors, []);
  console.log("Diff presentation E2E passed: removed heading typography, faded dense minimap, visible tracking marker, light/dark header separation at 1100/820/640px with commit action, rename input, cleanup and unchanged document.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
