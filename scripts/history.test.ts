import { expect, test } from "bun:test";
import { CREATION_MS, createHistory, emptyIndex, MAX_ENTRIES, parseIndex, QUIET_MS, recordKept, recordOpen, recordWrite, referenced, RETENTION_MS, sha256, trim, type HistoryBackend } from "../src/history";

const T = 1_800_000_000_000;

test("a write starts an edit that holds the text from before it", () => {
  const index = recordWrite(emptyIndex(), "a", "b", T);
  expect(index).toEqual({ version: 1, known: "b", entries: [{ at: T, last: T, before: "a", after: "b" }] });
});

test("writes close together extend one edit and keep its first baseline", () => {
  let index = recordWrite(emptyIndex(), "a", "b", T);
  index = recordWrite(index, "b", "c", T + QUIET_MS - 1);
  expect(index.entries).toEqual([{ at: T, last: T + QUIET_MS - 1, before: "a", after: "c", summary: undefined }]);
  expect(index.known).toBe("c");
  index = recordWrite(index, "c", "d", T + 2 * QUIET_MS);
  expect(index.entries.map(e => e.before)).toEqual(["c", "a"]);
});

test("a rewrite over the user's own edits gets an edit of its own, so their text is never folded away", () => {
  let index = recordWrite(emptyIndex(), "a", "b", T);
  index = recordWrite(index, "b + mine", "c", T + 1000, true);
  expect(index.entries.map(e => e.before)).toEqual(["b + mine", "a"]);
  expect(referenced(index)).toContain("b + mine");
});

test("the user's own text stays referenced until it is old", () => {
  let index = recordKept(emptyIndex(), "mine", T);
  expect(recordKept(index, "mine", T + 1)).toBe(index);
  expect(referenced(index)).toEqual(["mine"]);
  expect(parseIndex(JSON.stringify(index)).kept).toEqual([{ at: T, hash: "mine" }]);
  expect(trim(index, T + RETENTION_MS + 1).kept).toBeUndefined();
});

test("a write that changes nothing records no edit", () => {
  expect(recordWrite(emptyIndex(), "a", "a", T).entries).toEqual([]);
});

test("old and surplus edits are dropped", () => {
  const entries = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => ({ at: T - i, last: T - i, before: "h" + i }));
  expect(trim({ ...emptyIndex(), entries }, T).entries).toHaveLength(MAX_ENTRIES);
  const old = { at: T - RETENTION_MS - 1, last: T - RETENTION_MS - 1, before: "old" };
  expect(trim({ ...emptyIndex(), entries: [old] }, T).entries).toEqual([]);
});

test("opening a file that changed while the app was closed records that edit", () => {
  const first = recordOpen(emptyIndex(), "a", T, T);
  expect(first).toEqual({ version: 1, known: "a", entries: [] });
  expect(recordOpen(first, "a", T + 5, T + 5)).toBe(first);
  const changed = recordOpen(first, "b", T + 1000, T + 2000);
  expect(changed.known).toBe("b");
  expect(changed.entries).toEqual([{ at: T + 1000, last: T + 1000, before: "a", after: "b" }]);
});

test("every text the index needs is kept, and no other", () => {
  const index = recordWrite(recordWrite(emptyIndex(), "a", "b", T), "c", "d", T + 3 * QUIET_MS);
  expect(referenced(index).sort()).toEqual(["a", "b", "c", "d"]);
});

test("a damaged index starts empty", () => {
  for (const bad of [null, 1, "", "{", "{}", '{"version":2,"entries":[]}', '{"version":1,"entries":5}']) expect(parseIndex(bad)).toEqual(emptyIndex());
  expect(parseIndex('{"version":1,"known":"k","entries":[{"at":1,"last":2,"before":"b"},{"nope":true}]}')).toEqual({
    version: 1,
    known: "k",
    entries: [{ at: 1, last: 2, before: "b", after: "k" }],
  });
});

function memory() {
  const state = { index: null as string | null, blobs: new Map<string, string>(), pruned: [] as string[][] };
  const backend: HistoryBackend = {
    readIndex: async () => state.index,
    writeIndex: async json => { state.index = json; },
    readBlob: async hash => state.blobs.get(hash) ?? null,
    writeBlob: async (hash, text) => { if (!state.blobs.has(hash)) state.blobs.set(hash, text); },
    prune: async keep => { state.pruned.push(keep); for (const hash of [...state.blobs.keys()]) if (!keep.includes(hash)) state.blobs.delete(hash); },
  };
  return { state, backend };
}

test("an edit and its baseline text survive a new session", async () => {
  const { state, backend } = memory();
  let clock = T;
  const first = createHistory(backend, () => clock);
  await first.opened("one", T - 5000);
  await first.wrote("one", "two");
  expect(first.entries()).toHaveLength(1);

  const second = createHistory(backend, () => clock + 3_600_000);
  await second.load();
  expect(second.entries()).toEqual([{ at: T, last: T, before: await sha256("one"), after: await sha256("two") }]);
  expect(await second.text(second.entries()[0].before)).toBe("one");
  // Only the baseline and the known text are kept.
  expect([...state.blobs.values()].sort()).toEqual(["one", "two"]);
  clock += 1;
});

test("saving moves the known text, so the next open sees no outside edit", async () => {
  const { backend } = memory();
  const session = createHistory(backend, () => T);
  await session.opened("one", T);
  session.saved("one plus mine");
  await session.flush();
  const later = createHistory(backend, () => T + 1000);
  await later.opened("one plus mine", T + 500);
  expect(later.entries()).toEqual([]);
});

test("a change made while the app was closed becomes an edit on the next open", async () => {
  const { backend } = memory();
  await createHistory(backend, () => T).opened("one", T);
  const later = createHistory(backend, () => T + 10_000);
  await later.opened("one changed elsewhere", T + 5000);
  expect(later.entries()).toEqual([{ at: T + 5000, last: T + 5000, before: await sha256("one"), after: await sha256("one changed elsewhere") }]);
  expect(await later.text(later.entries()[0].before)).toBe("one");
});

test("writes while the file is still new are its first version, not an edit", async () => {
  const { backend } = memory();
  const session = createHistory({ ...backend, created: async () => T - CREATION_MS + 1000 }, () => T);
  await session.opened("one", T - 5000);
  await session.wrote("one", "two");
  expect(session.entries()).toEqual([]);
  const later = createHistory({ ...backend, created: async () => T - CREATION_MS - 1 }, () => T + 2000);
  await later.wrote("two", "three");
  expect(later.entries()).toEqual([{ at: T + 2000, last: T + 2000, before: await sha256("two"), after: await sha256("three") }]);
});

test("the user's own text is still kept when the file is new", async () => {
  const { backend } = memory();
  const session = createHistory({ ...backend, created: async () => T - 1000 }, () => T);
  await session.wrote("mine", "theirs", true);
  expect(session.entries()).toHaveLength(1);
});

test("a missing text reads as null, and a broken backend index as empty", async () => {
  const { state, backend } = memory();
  state.index = "garbage";
  const session = createHistory(backend, () => T);
  await session.load();
  expect(session.entries()).toEqual([]);
  expect(await session.text("f".repeat(64))).toBeNull();
});
