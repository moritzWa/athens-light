// Three-way merge, used when an outside program rewrites a file that holds edits made in the app.
// "base" is the text both sides started from, "mine" the editor, "theirs" what is now on disk.
// Changes either side made alone are kept. Where both changed the same place differently, mine wins
// and the merge reports a conflict.

export type Merged = { text: string; conflicts: number };

const MAX_CELLS = 4_000_000;

// Pairs of equal items, in order. Null when the texts differ too much to compare in reasonable time.
function matches(a: string[], b: string[]): [number, number][] | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - start - end;
  const m = b.length - start - end;
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  if (n > 0 && m > 0) {
    if ((n + 1) * (m + 1) > MAX_CELLS) return null;
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
      else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
      else j++;
    }
  }
  for (let k = end; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

// Whether the long side is the short side with more before or after it, so it already says everything the short one does.
const holds = (long: string[], short: string[]) =>
  short.length > 0 && long.length > short.length && (short.every((item, i) => item === long[i]) || short.every((item, i) => item === long[long.length - short.length + i]));

type Chunk = { base: string[]; mine: string[]; theirs: string[] };

// Splits the three texts at every item that the base shares with both sides.
function chunks(base: string[], mine: string[], theirs: string[]): Chunk[] | null {
  const a = matches(base, mine);
  const b = matches(base, theirs);
  if (!a || !b) return null;
  const inMine = new Map(a);
  const inTheirs = new Map(b);
  const out: Chunk[] = [];
  let at = [0, 0, 0];
  const cut = (to: [number, number, number]) => {
    out.push({ base: base.slice(at[0], to[0]), mine: mine.slice(at[1], to[1]), theirs: theirs.slice(at[2], to[2]) });
    at = to;
  };
  for (let i = 0; i < base.length; i++) {
    const x = inMine.get(i);
    const y = inTheirs.get(i);
    if (x === undefined || y === undefined) continue;
    cut([i, x, y]);
    cut([i + 1, x + 1, y + 1]);
  }
  cut([base.length, mine.length, theirs.length]);
  return out;
}

function merge(base: string[], mine: string[], theirs: string[], refine: ((chunk: Chunk) => Merged | null) | null): { parts: string[]; conflicts: number } {
  const parts: string[] = [];
  let conflicts = 0;
  const split = chunks(base, mine, theirs);
  if (!split) return { parts: mine, conflicts: same(mine, theirs) ? 0 : 1 };
  for (const chunk of split) {
    if (same(chunk.mine, chunk.base)) parts.push(...chunk.theirs);
    else if (same(chunk.theirs, chunk.base) || same(chunk.theirs, chunk.mine)) parts.push(...chunk.mine);
    else if (holds(chunk.theirs, chunk.mine)) parts.push(...chunk.theirs);
    else if (holds(chunk.mine, chunk.theirs)) parts.push(...chunk.mine);
    else {
      const finer = chunk.base.length && chunk.mine.length && chunk.theirs.length ? refine?.(chunk) : null;
      if (finer && finer.conflicts === 0) parts.push(finer.text);
      else {
        parts.push(...chunk.mine);
        conflicts++;
      }
    }
  }
  return { parts, conflicts };
}

const words = (text: string) => text.split(/(\s+)/).filter(part => part !== "");

/** Merges by line, then by word inside lines both sides changed. */
export function merge3(base: string, mine: string, theirs: string): Merged {
  if (mine === theirs || theirs === base) return { text: mine, conflicts: 0 };
  if (mine === base) return { text: theirs, conflicts: 0 };
  const lines = (text: string) => text.split("\n");
  const refine = (chunk: Chunk): Merged | null => {
    const result = merge(words(chunk.base.join("\n")), words(chunk.mine.join("\n")), words(chunk.theirs.join("\n")), null);
    return { text: result.parts.join(""), conflicts: result.conflicts };
  };
  const { parts, conflicts } = merge(lines(base), lines(mine), lines(theirs), refine);
  return { text: parts.join("\n"), conflicts };
}
