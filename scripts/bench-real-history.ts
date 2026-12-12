// Scratch benchmark: opens a copy of a real essay and its edit history and times the Changes view.
//   HISTORY_COPY=<folder with index.json and texts> ESSAY=<the essay's file> [BROWSER=webkit] bun scripts/bench-real-history.ts
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture } from "./browser-fixture";

const history = process.env.HISTORY_COPY!;
const current = await readFile(process.env.ESSAY!, "utf8");
const directory = await mkdtemp(join(tmpdir(), "athens-bench-"));
const file = join(directory, "note.md");
await writeFile(file, current);
const fixture = await browserFixture(current, directory, file, history);
try {
  const { page } = fixture;
  const chromium = process.env.BROWSER !== "webkit";
  const cdp = chromium ? await page.context().newCDPSession(page) : null;
  await cdp?.send("Profiler.enable");
  await cdp?.send("Profiler.start");
  let t = Date.now();
  await page.reload();
  await page.locator("#changes-button").waitFor({ timeout: 120000 });
  console.log("load -> button ms", Date.now() - t, await page.locator("#changes-button").textContent());
  t = Date.now();
  await page.locator("#changes-button").click();
  await page.locator(".changes-position").filter({ hasText: "of" }).waitFor({ timeout: 120000 });
  console.log("toggle on ms", Date.now() - t, await page.locator(".changes-position").textContent());
  await page.keyboard.press("Escape");
  t = Date.now();
  await page.locator("#changes-more").click();
  const rows = () => page.evaluate(() => [...document.querySelectorAll("#changes-menu .changes-stat")].filter(s => s.textContent).length);
  const marks: string[] = [];
  while (Date.now() - t < 120000) {
    const n = await rows();
    marks.push(Math.round((Date.now() - t) / 100) / 10 + "s:" + n);
    if (n >= 15) break;
    await page.waitForTimeout(500);
  }
  console.log("menu stats ms", Date.now() - t, marks.join(" "));
  if (cdp) {
    const { profile } = (await cdp.send("Profiler.stop")) as any;
    const self = new Map<string, number>();
    const byId = new Map(profile.nodes.map((n: any) => [n.id, n]));
    profile.samples.forEach((id: number, i: number) => {
      const n: any = byId.get(id);
      const key = n.callFrame.functionName + " " + n.callFrame.url.split("/").pop() + ":" + n.callFrame.lineNumber;
      self.set(key, (self.get(key) ?? 0) + profile.timeDeltas[i] / 1000);
    });
    console.log([...self].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => Math.round(v) + "ms " + k).join("\n"));
  }
} finally { await fixture.close(); }
