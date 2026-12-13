import { test, expect } from "bun:test";
import { compute } from "../src/history-compute";
import { parseIndex, createHistory, entryId, sha256, QUIET_MS } from "../src/history";

test("worker uses the editor's word diff, including images and footnotes", () => {
  const from = "# Essay\n\nA brown fox.[^1]\n\n[^1]: A note.\n";
  const to = "# Essay\n\nA red fox.[^1]\n\n![chart](chart.png)\n\n[^1]: A note.\n";
  const s: any = compute({ kind: "summary", before: "a", after: "b", from, to });
  expect(s.added).toBe(2); expect(s.deleted).toBe(1);
  expect(s.prompt).toContain("red");
});

test("worker parses task lists, table and inline comments without a window", () => {
  const from = "- [ ] Task\n\n| A | B |\n| --- | --- |\n| One | Two |\n\nText<!-- note --> end.\n";
  const s: any = compute({ kind: "summary", before: "c", after: "d", from, to: from.replace("Two", "Three") });
  expect(s.added).toBe(1); expect(s.deleted).toBe(1);
});

test("legacy snapshots migrate once and are preserved across own saves", async () => {
  const blobs = new Map<string, string>();
  const one = await sha256("one"), two = await sha256("two");
  blobs.set(one, "one"); blobs.set(two, "two");
  let json = JSON.stringify({ version: 1, known: two, entries: [{ at: 100, last: 100, before: one }] });
  const h = createHistory({ readIndex: async () => json, writeIndex: async s => { json = s; }, readBlob: async k => blobs.get(k), writeBlob: async (k, s) => { blobs.set(k, s); }, prune: async () => {} }, () => 1000);
  await h.load();
  const e = h.entries()[0];
  expect(e.after).toBe(two);
  const summary = { after: two, added: 1, deleted: 1, fallback: "Rewrote text" };
  await h.summarize(entryId(e), summary);
  h.saved("My own later text"); await h.flush();
  expect(h.entries()[0].summary).toEqual(summary);
  expect(h.entries()[0].after).toBe(two);
  // A late result from a previous burst cannot overwrite a newer summary or title.
  await h.wrote("two", "three");
  await h.summarize(entryId(e), summary, "Stale model name");
  expect(h.entries()[0].summary).toBeUndefined();
  expect(h.entries()[0].title).toBeUndefined();
  expect(h.entries()[0].after).toBe(await sha256("three"));
});
