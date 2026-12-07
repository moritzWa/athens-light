import assert from "node:assert/strict";
import { browserFixture } from "./browser-fixture";

const { page, errors, close } = await browserFixture("Before.\n\n![Diagram](assets/diagram.svg)\n\nAfter.");
try {
  await page.route("**/fixture-image?**", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><defs><marker id="tip" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="10" markerHeight="10" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="red"/></marker></defs><path d="M20,50 H200" stroke="red" stroke-width="3" marker-end="url(#tip)"/></svg>' }));
  await page.reload();
  const wrapper = page.locator(".document-image");
  await page.waitForFunction(() => (document.querySelector(".document-image img") as HTMLImageElement)?.naturalWidth > 0);
  await wrapper.click();
  const copy = page.getByRole("button", { name: "Copy image", exact: true });
  await copy.waitFor();
  await copy.click();
  await page.getByRole("status").filter({ hasText: "Image copied" }).waitFor();
  const copies = await page.evaluate(() => (window as any).__fixture.imageCopies as string[]);
  assert.equal(copies.length, 1);
  assert(copies[0].startsWith("data:image/png;base64,iVBOR"), "an SVG is copied as the bitmap the window draws, not as its file path");
  const marker = await page.evaluate(src => new Promise<number[]>(resolve => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      resolve(Array.from(ctx.getImageData(410, 100, 1, 1).data));
    };
    image.src = src;
  }), copies[0]);
  assert.deepEqual(marker, [255, 0, 0, 255], "copied pixels include the arrowhead beyond the line endpoint");
  assert.deepEqual(errors, []);
  console.log("SVG copy E2E passed: copied as a 2x bitmap rendered by the window.");
} finally { await close(); }
