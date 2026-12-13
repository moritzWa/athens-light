// A record, per document, of the text it held just before outside programs rewrote it, so the
// Changes view can show what happened since, hours or restarts later.

// Outside writes this close together are one edit: an agent often saves a file many times in a row.
export const QUIET_MS = 2 * 60_000;
export const MAX_ENTRIES = 30;
export const MAX_KEPT = 30;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;
// A file this young is still having its first version written, which is not an edit of anything.
export const CREATION_MS = 15 * 60_000;

/** The text before an edit (a hash into the store), when the edit began, and when it last wrote. The title is a short name for the edit, made when it had last written at `titleLast`. */
export type EditSummary = { after: string; added: number; deleted: number; fallback: string; nameRetryAt?: number };
export type Entry = { at: number; last: number; before: string; after?: string; title?: string; titleLast?: number; summary?: EditSummary };
/** A text of the user's own that an outside write replaced or merged into, kept so it can always be recovered. */
export type Kept = { at: number; hash: string };
/** known: the text the app last saw on disk, to notice changes made while the app was closed. Newest entry first. */
export type Index = { version: 1; known: string | null; entries: Entry[]; kept?: Kept[] };

/** A name someone gave an edit on purpose, for instance an agent through `athens-light history name`. */
export type ExplicitName = { name: string; by: string };

/** The id of an edit: when it began and the first characters of the text it started from. Later writes joining the edit change neither. The same formula is in history.rs. */
export const entryId = (e: Pick<Entry, "at" | "before">) => Math.max(0, Math.trunc(e.at)).toString(36) + "-" + e.before.slice(0, 8);

function validSummary(s: any): s is EditSummary {
  return typeof s?.after === "string" && Number.isSafeInteger(s?.added) && s.added >= 0 && Number.isSafeInteger(s?.deleted) && s.deleted >= 0 && typeof s?.fallback === "string";
}
export const emptyIndex = (): Index => ({ version: 1, known: null, entries: [] });

export function parseIndex(json: unknown): Index {
  if (typeof json !== "string") return emptyIndex();
  try {
    const data = JSON.parse(json);
    if (data?.version !== 1 || !Array.isArray(data.entries)) return emptyIndex();
    const entries: Entry[] = data.entries
      .filter((e: any) => typeof e?.at === "number" && typeof e?.last === "number" && typeof e?.before === "string")
      .map((e: any) => ({
        at: e.at,
        last: e.last,
        before: e.before,
        ...(typeof e.after === "string" ? { after: e.after } : {}),
        ...(validSummary(e.summary) ? { summary: e.summary } : {}),
        ...(typeof e.title === "string" && typeof e.titleLast === "number" ? { title: e.title, titleLast: e.titleLast } : {}),
      }));
    // Freeze legacy result snapshots before known changes on the next save.
    entries.forEach((e, i) => { e.after ??= i ? entries[i - 1].before : typeof data.known === "string" ? data.known : undefined; });
    const kept: Kept[] = Array.isArray(data.kept) ? data.kept.filter((k: any) => typeof k?.at === "number" && typeof k?.hash === "string") : [];
    return { version: 1, known: typeof data.known === "string" ? data.known : null, entries, ...(kept.length ? { kept } : {}) };
  } catch {
    return emptyIndex();
  }
}

/** Drops what is too old or too many. */
export function trim(index: Index, now: number): Index {
  const entries = index.entries.filter(e => now - e.last < RETENTION_MS).slice(0, MAX_ENTRIES);
  const kept = (index.kept ?? []).filter(k => now - k.at < RETENTION_MS).slice(0, MAX_KEPT);
  const { kept: _, ...rest } = index;
  return { ...rest, entries, ...(kept.length ? { kept } : {}) };
}

/** Every text the index points at. */
export const referenced = (index: Index): string[] => [
  ...new Set([...(index.known ? [index.known] : []), ...index.entries.flatMap(e => e.after ? [e.before, e.after] : [e.before]), ...(index.kept ?? []).map(k => k.hash)]),
];

/**
 * An outside program rewrote the file, which held "before" and now holds "after".
 * "own" means "before" holds edits made in the app: that text always gets an edit of its own,
 * because folding it into an earlier edit would leave nothing pointing at it.
 */
export function recordWrite(index: Index, before: string, after: string, now: number, own = false): Index {
  if (before === after) return { ...index, known: after };
  const [newest, ...older] = index.entries;
  const entries =
    newest && !own && now - newest.last < QUIET_MS
      ? [{ ...newest, last: now, after, summary: undefined }, ...older]
      : [{ at: now, last: now, before, after }, ...index.entries];
  return trim({ ...index, known: after, entries }, now);
}

/** Names the edit that began at `at`, unless that edit has written again since `last`. */
export function recordTitle(index: Index, at: number, last: number, title: string): Index {
  return { ...index, entries: index.entries.map(e => (e.at === at && e.last === last ? { ...e, title, titleLast: last } : e)) };
}

/** The user's own text, which an outside write is about to replace or merge into. */
export function recordKept(index: Index, hash: string, now: number): Index {
  if (index.kept?.some(k => k.hash === hash)) return index;
  return trim({ ...index, kept: [{ at: now, hash }, ...(index.kept ?? [])] }, now);
}

/** The app opened the file: if it differs from what the app last saw, something else changed it while the app was away. */
export function recordOpen(index: Index, current: string, modified: number, now: number): Index {
  if (index.known === current) return index;
  if (index.known === null) return { ...index, known: current };
  const entries = [{ at: modified, last: modified, before: index.known, after: current }, ...index.entries].sort((a, b) => b.at - a.at);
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
  prune: (keep: string[], ids: string[]) => Promise<unknown>;
  // The explicit names of edits, by edit id. A name given before the edit was recorded is attached here.
  names?: (entries: { id: string; before: string }[]) => Promise<unknown>;
  // When the file was created, in milliseconds since the epoch.
  created?: () => Promise<unknown>;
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
      await backend.prune(referenced(index), index.entries.map(entryId));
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

  async function young() {
    try {
      const created = await backend.created?.();
      return typeof created === "number" && now() - created < CREATION_MS;
    } catch {
      return false;
    }
  }

  return {
    entries: (): Entry[] => index.entries,
    async load() {
      await update(current => current);
    },
    /** The file was opened with this text and this modification time. */
    async opened(text: string, modified: number) {
      const first = await young();
      await update(async current => {
        const hash = await store(text);
        return first ? { ...current, known: hash } : recordOpen(current, hash, modified > 1e11 ? modified : now(), now());
      });
    },
    /** The file was rewritten from outside. */
    async wrote(before: string, after: string, own = false) {
      const first = !own && (await young());
      await update(async current => {
        const [old, next] = [await store(before), await store(after)];
        return first ? { ...current, known: next } : recordWrite(current, old, next, now(), own);
      });
    },
    /** The edit that began at `at` is called `title`. */
    async title(at: number, last: number, title: string) {
      await update(current => recordTitle(current, at, last, title));
    },
    /** Save background results only if this is still the same edit and resulting snapshot. */
    async summarize(id: string, summary: EditSummary, title?: string) {
      await update(current => ({ ...current, entries: current.entries.map(e => entryId(e) === id && e.after === summary.after
        ? { ...e, summary, ...(title ? { title, titleLast: e.last } : {}) } : e) }));
    },
    /** The explicit names of the edits, by edit id; an edit nobody named is not in the map. */
    async names(): Promise<Map<string, ExplicitName>> {
      const found = new Map<string, ExplicitName>();
      const asked = index.entries.map(e => ({ id: entryId(e), before: e.before }));
      try {
        const stored = (await backend.names?.(asked)) as Record<string, { name?: unknown; by?: unknown }> | null | undefined;
        for (const [id, record] of Object.entries(stored ?? {})) {
          if (typeof record?.name === "string" && record.name.trim()) found.set(id, { name: record.name, by: typeof record.by === "string" ? record.by : "agent" });
        }
      } catch {
        /* Without names the automatic ones show. */
      }
      return found;
    },
    /** The text the app last saw on disk, which is what the newest edit led to. */
    known: (): string | null => index.known,
    /** The window holds this text of the user's own, and an outside write is about to replace or merge into it. */
    async keep(text: string) {
      await update(async current => recordKept(current, await store(text), now()));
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
