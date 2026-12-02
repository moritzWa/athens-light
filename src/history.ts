// A record, per document, of the text it held just before outside programs rewrote it, so the
// Changes view can show what happened since, hours or restarts later.

// Outside writes this close together are one edit: an agent often saves a file many times in a row.
export const QUIET_MS = 2 * 60_000;
export const MAX_ENTRIES = 30;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;

/** The text before an edit (a hash into the store), when the edit began, and when it last wrote. */
export type Entry = { at: number; last: number; before: string };
/** known: the text the app last saw on disk, to notice changes made while the app was closed. Newest entry first. */
export type Index = { version: 1; known: string | null; entries: Entry[] };

export const emptyIndex = (): Index => ({ version: 1, known: null, entries: [] });

export function parseIndex(json: unknown): Index {
  if (typeof json !== "string") return emptyIndex();
  try {
    const data = JSON.parse(json);
    if (data?.version !== 1 || !Array.isArray(data.entries)) return emptyIndex();
    const entries: Entry[] = data.entries.filter(
      (e: any) => typeof e?.at === "number" && typeof e?.last === "number" && typeof e?.before === "string",
    );
    return { version: 1, known: typeof data.known === "string" ? data.known : null, entries };
  } catch {
    return emptyIndex();
  }
}

/** Drops what is too old or too many. */
export function trim(index: Index, now: number): Index {
  const entries = index.entries.filter(e => now - e.last < RETENTION_MS).slice(0, MAX_ENTRIES);
  return { ...index, entries };
}

/** Every text the index points at. */
export const referenced = (index: Index): string[] => [...new Set([...(index.known ? [index.known] : []), ...index.entries.map(e => e.before)])];

/** An outside program rewrote the file, which held "before" and now holds "after". */
export function recordWrite(index: Index, before: string, after: string, now: number): Index {
  if (before === after) return { ...index, known: after };
  const [newest, ...older] = index.entries;
  const entries =
    newest && now - newest.last < QUIET_MS ? [{ ...newest, last: now }, ...older] : [{ at: now, last: now, before }, ...index.entries];
  return trim({ ...index, known: after, entries }, now);
}

/** The app opened the file: if it differs from what the app last saw, something else changed it while the app was away. */
export function recordOpen(index: Index, current: string, modified: number, now: number): Index {
  if (index.known === current) return index;
  if (index.known === null) return { ...index, known: current };
  const entries = [{ at: modified, last: modified, before: index.known }, ...index.entries].sort((a, b) => b.at - a.at);
  return trim({ ...index, known: current, entries }, Math.max(modified, now));
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export type HistoryBackend = {
  readIndex: () => Promise<unknown>;
  writeIndex: (json: string) => Promise<unknown>;
  readBlob: (hash: string) => Promise<unknown>;
  writeBlob: (hash: string, text: string) => Promise<unknown>;
  prune: (keep: string[]) => Promise<unknown>;
};

export type FileHistory = ReturnType<typeof createHistory>;

export function createHistory(backend: HistoryBackend, now: () => number = () => Date.now()) {
  let index = emptyIndex();
  let queue: Promise<unknown> = Promise.resolve();
  const texts = new Map<string, string>();

  // Changes run one at a time and read the stored index first, so two windows on one file do not overwrite each other.
  function update(change: (index: Index) => Promise<Index> | Index): Promise<void> {
    const run = queue.then(async () => {
      index = parseIndex(await backend.readIndex());
      index = await change(index);
      await backend.writeIndex(JSON.stringify(index));
      await backend.prune(referenced(index));
    });
    queue = run.catch(() => {});
    return run;
  }

  async function store(text: string) {
    const hash = await sha256(text);
    texts.set(hash, text);
    await backend.writeBlob(hash, text);
    return hash;
  }

  return {
    entries: (): Entry[] => index.entries,
    async load() {
      await update(current => current);
    },
    /** The file was opened with this text and this modification time. */
    async opened(text: string, modified: number) {
      await update(async current => recordOpen(current, await store(text), modified > 1e11 ? modified : now(), now()));
    },
    /** The file was rewritten from outside. */
    async wrote(before: string, after: string) {
      await update(async current => recordWrite(current, await store(before), await store(after), now()));
    },
    /** The app saved this text: from now on it is the text the app knows is on disk. */
    saved(text: string) {
      update(async current => ({ ...current, known: await store(text) })).catch(error => console.warn("Could not note the saved text", error));
    },
    /** Resolves when everything noted so far is stored. */
    flush: (): Promise<void> => queue.then(() => undefined),
    /** The saved text for a hash, from this session or from the store. */
    async text(hash: string): Promise<string | null> {
      const known = texts.get(hash);
      if (known !== undefined) return known;
      const stored = await backend.readBlob(hash);
      if (typeof stored !== "string") return null;
      texts.set(hash, stored);
      return stored;
    },
    destroy() {},
  };
}
