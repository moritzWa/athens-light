import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

// Words (with inner apostrophes and hyphens) and single punctuation marks.
const TOKEN = /[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu;
const WORD = /[\p{L}\p{N}]/u;
const END = "¶";
// Past this many comparisons a stretch of changed text is shown as replaced outright.
const MAX_CELLS = 4_000_000;

export type Change =
  /** Text that is in the new document. */
  | { kind: "added"; from: number; to: number }
  /** Text that only the old document had, drawn at a position of the new one. A block is a whole paragraph. */
  | { kind: "deleted"; pos: number; text: string; block: boolean };

export type DocDiff = { changes: Change[]; added: number; deleted: number };

type Block = { text: string; start: number; end: number; before: number; after: number };
type Token = { s: string; block: number; from: number; to: number; end: boolean };

function blocksOf(doc: ProseMirrorNode): Block[] {
  const blocks: Block[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // One character per inline atom, so an offset in the text is an offset in the document.
    const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
    blocks.push({ text, start: pos + 1, end: pos + 1 + node.content.size, before: pos, after: pos + node.nodeSize });
    return false;
  });
  return blocks;
}

function tokensOf(blocks: Block[], first: number, last: number): Token[] {
  const tokens: Token[] = [];
  for (let b = first; b < last; b++) {
    for (const match of blocks[b].text.matchAll(TOKEN)) {
      tokens.push({ s: match[0], block: b, from: match.index!, to: match.index! + match[0].length, end: false });
    }
    const length = blocks[b].text.length;
    tokens.push({ s: END, block: b, from: length, to: length, end: true });
  }
  return tokens;
}

/** Index pairs of a longest common subsequence of a and b, in order. */
export function commonPairs(a: string[], b: string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0 && n * m <= MAX_CELLS) {
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * width + j] =
          a[start + i] === b[start + j]
            ? lcs[(i + 1) * width + j + 1] + 1
            : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
      else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) i++;
      else j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

/**
 * What changed in the words of the text, from oldDoc to newDoc. Paragraphs that are
 * the same on both sides anchor the comparison; the words between them are compared
 * one by one. Formatting-only changes are not reported.
 */
export function diffDocs(oldDoc: ProseMirrorNode, newDoc: ProseMirrorNode): DocDiff {
  const oldBlocks = blocksOf(oldDoc);
  const newBlocks = blocksOf(newDoc);
  const changes: Change[] = [];
  let added = 0;
  let deleted = 0;

  const anchors = commonPairs(oldBlocks.map(b => b.text), newBlocks.map(b => b.text));
  let oi = 0;
  let ni = 0;
  for (const [ai, aj] of [...anchors, [oldBlocks.length, newBlocks.length] as [number, number]]) {
    if (oi < ai || ni < aj) compareGap(oi, ai, ni, aj);
    oi = ai + 1;
    ni = aj + 1;
  }

  function compareGap(oldFrom: number, oldTo: number, newFrom: number, newTo: number) {
    const a = tokensOf(oldBlocks, oldFrom, oldTo);
    const b = tokensOf(newBlocks, newFrom, newTo);
    const pairs = commonPairs(a.map(t => t.s), b.map(t => t.s));
    // Where a block widget for removed paragraphs goes when the new side is at index j.
    const blockPos = (j: number) => {
      if (j < b.length) return newBlocks[b[j].block].before;
      if (newTo < newBlocks.length) return newBlocks[newTo].before;
      return newBlocks.length ? newBlocks[newBlocks.length - 1].after : 0;
    };
    const atBlockStart = (j: number) => j >= b.length || j === 0 || b[j - 1].end;

    function addedRun(from: number, to: number) {
      let current: { block: number; from: number; to: number } | null = null;
      const flush = () => {
        if (current) {
          const block = newBlocks[current.block];
          changes.push({ kind: "added", from: block.start + current.from, to: block.start + current.to });
        }
        current = null;
      };
      for (let k = from; k < to; k++) {
        const t = b[k];
        if (t.end) {
          flush();
          continue;
        }
        if (WORD.test(t.s)) added++;
        if (current && current.block === t.block && newBlocks[t.block].text.slice(current.to, t.from).trim() === "") current.to = t.to;
        else {
          flush();
          current = { block: t.block, from: t.from, to: t.to };
        }
      }
      flush();
    }

    function deletedRun(from: number, to: number, j: number) {
      for (let k = from; k < to; k++) if (!a[k].end && WORD.test(a[k].s)) deleted++;
      const parts: Token[][] = [[]];
      for (let k = from; k < to; k++) {
        parts[parts.length - 1].push(a[k]);
        if (a[k].end) parts.push([]);
      }
      if (!parts[parts.length - 1].length) parts.pop();
      const textOf = (tokens: Token[]) => {
        const words = tokens.filter(t => !t.end);
        if (!words.length) return "";
        return oldBlocks[words[0].block].text.slice(words[0].from, words[words.length - 1].to);
      };
      const hasEnd = parts.some(p => p[p.length - 1].end);
      const whole =
        hasEnd && (from === 0 || a[from - 1].end) && a[to - 1].end && atBlockStart(j);
      if (whole) {
        const pos = blockPos(j);
        for (const part of parts) {
          const text = textOf(part);
          if (text) changes.push({ kind: "deleted", pos, text, block: true });
        }
        return;
      }
      const text = parts.map(textOf).filter(Boolean).join(" ↵ ") || (hasEnd ? "↵" : "");
      if (!text) return;
      if (j < b.length) {
        const t = b[j];
        const block = newBlocks[t.block];
        changes.push({ kind: "deleted", pos: block.start + t.from, text, block: false });
      } else changes.push({ kind: "deleted", pos: blockPos(j), text, block: true });
    }

    let i = 0;
    let j = 0;
    for (const [pi, pj] of [...pairs, [a.length, b.length] as [number, number]]) {
      if (i < pi) deletedRun(i, pi, j);
      if (j < pj) addedRun(j, pj);
      i = pi + 1;
      j = pj + 1;
    }
  }

  return { changes, added, deleted };
}

/** Where each stretch of changes starts, one entry per paragraph that has any, in reading order. */
export function changeRegions(doc: ProseMirrorNode, changes: Change[]): number[] {
  const regions = new Map<number, number>();
  for (const change of changes) {
    const pos = change.kind === "added" ? change.from : change.pos;
    const $pos = doc.resolve(Math.min(pos, doc.content.size));
    const key = $pos.parent.isTextblock && !(change.kind === "deleted" && change.block) ? $pos.before() : pos;
    regions.set(key, Math.min(regions.get(key) ?? pos, pos));
  }
  return [...regions].sort((x, y) => x[0] - y[0]).map(entry => entry[1]);
}
