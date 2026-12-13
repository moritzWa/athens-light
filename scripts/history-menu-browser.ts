import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { browserFixture } from "./browser-fixture";
const directory = await mkdtemp(join(tmpdir(), "athens-history-menu-"));
const file = join(directory, "essay.md");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const base = Array.from({ length: 800 }, (_, i) => "Paragraph " + i + ". " + "Readers study acquisitions, company histories and the stories behind them. ".repeat(7)).join("\n\n");
const versions = Array.from({ length: 26 }, (_, i) => base + "\n\n" + Array.from({ length: i }, (_, j) => "Added acquisition story number " + j + ".").join("\n\n"));
const current = versions.at(-1)!;
const at = Date.now();
const entries = Array.from({ length: 25 }, (_, i) => ({ at: at - (i + 1) * 180000, last: at - (i + 1) * 180000, before: hash(versions[24 - i]) }));
await writeFile(file, current);
await writeFile(join(directory, "index.json"), JSON.stringify({ version: 1, known: hash(current), entries }));
for (const text of versions) await writeFile(join(directory, hash(text) + ".md"), text);
const fixture = await browserFixture(current, directory, file, directory);
try {
  const { page, errors } = fixture;
  await page.locator("#changes-button").waitFor({ timeout: 30000 });
  // Cold migration: only click to first paint is measured; no full-history parsing on this path.
  const open = () => page.evaluate(() => new Promise<number>(resolve => {
    const start = performance.now();
    (document.querySelector("#changes-more") as HTMLButtonElement).click();
    requestAnimationFrame(() => resolve(performance.now() - start));
  }));
  const cold = await open();
  assert(cold < 250, "cold menu opening took " + cold + "ms");
  assert.equal(await page.locator("#changes-menu [role=menuitemradio]").count(), 15);
  await page.locator("#changes-more").click();
  assert.equal(await page.locator("#changes-menu").isVisible(), false, "migration blocked closing the menu");
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const deadline = performance.now() + 120000;
    const timer = setInterval(async () => {
      const index = await fetch("/fixture-history?kind=index").then(r => r.json());
      if (index.entries.length === 25 && index.entries.every((e: any) => e.after && e.summary?.after === e.after && e.summary?.nameRetryAt)) { clearInterval(timer); resolve(); }
      else if (performance.now() > deadline) { clearInterval(timer); reject(new Error("Metadata migration timed out")); }
    }, 100);
  }));
  const readIndex = () => page.evaluate(() => fetch("/fixture-history?kind=index").then(r => r.json()));
  const prepared = await readIndex();
  assert.equal(prepared.entries[0].summary.added, 5);
  assert.equal(prepared.entries[14].summary.added, 5, "per-edit counts were replaced by cumulative counts");
  await page.reload();
  await page.locator("#changes-button").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1000); // Let startup naming attempts finish. Menu must never trigger more.
  const reads = await page.evaluate(() => (window as any).__fixture.historyBlobReads);
  const warm = await open();
  const stats = await page.locator("#changes-menu .changes-stat").allTextContents();
  assert.equal(stats.length, 15);
  assert(stats.every(s => /\+5\s*−0/.test(s)), "all saved per-edit counts must be present at first paint");
  await page.locator("#changes-more").click();
  assert.equal(await page.evaluate(() => (window as any).__fixture.historyBlobReads), reads, "opening menu read snapshot text");
  assert(warm < 100, "warm menu opening took " + warm + "ms");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ words: current.split(/\s+/).length, edits: 25, coldMenuMs: cold, warmMenuMs: warm, menuSnapshotReads: 0 }));
  console.log("History menu E2E passed: responsive cold migration, persisted individual counts, metadata-only reopen after restart.");
} finally { await fixture.close(); await rm(directory, { recursive: true, force: true }); }
