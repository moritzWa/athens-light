import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

const directory = await mkdtemp(join(tmpdir(), "athens-agent-diff-notes-"));
const file = join(directory, "note.md");
// Definitions sit after the paragraph that cites them, but the editor keeps them at the end of the document.
const original = "# Notes\n\nOne.[^1]\n\n[^1]: The first note has several words in it.\n\nTwo.[^2]\n\n[^2]: The second note has several words too.\n\nThree.\n";
const changed = original.replace("Three.", "Three, extended.");

await writeFile(file, original);
const fixture = await browserFixture(original, directory, file);
try {
  const { page, errors } = fixture;
  await page.getByText("Three.").waitFor();
  await writeFile(file, changed);
  await page.locator("#changes-button").waitFor({ timeout: 4000 });
  assert.equal((await page.locator("#changes-button").textContent())?.replace(/\s+/g, " ").trim(), "Changes+1−0", "moved footnote definitions counted as changes");
  assert.deepEqual(errors, []);
  console.log("Agent diff footnote E2E passed: footnotes the editor moves are not changes.");
} finally {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
}
