import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

// Words (with inner apostrophes and hyphens) and single punctuation marks.
const TOKEN = /[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu;
const WORD = /[\p{L}\p{N}]/u;
// Past this many comparisons a stretch of changed text is shown as replaced outright.
const MAX_CELLS = 4_000_000;
// How alike two paragraphs must be (0 to 1) to count as the same paragraph, edited.
const SAME_PARAGRAPH = 0.4;

export type Change =
  /** Text that is in the new document. A block is a whole image, from just before it to just after it. */
  | { kind: "added"; from: number; to: number; block?: boolean }
  /** Text that only the old document had, drawn at a position of the new one. A block is a whole paragraph or image. */
  | { kind: "deleted"; pos: number; text: string; block: boolean; headingLevel?: number; image?: { src: string; alt: string } };

export type DocDiff = { changes: Change[]; added: number; deleted: number };

type Token = { s: string; from: number; to: number };
type Block = { text: string; start: number; end: number; before: number; after: number; tokens: Token[]; counts?: Map<string, number>; headingLevel?: number; image?: { src: string; alt: string } };

// A document never changes in place, and the open one is compared with every earlier version in turn.
const blocksCache = new WeakMap<ProseMirrorNode, Block[]>();
function blocksOf(doc: ProseMirrorNode): Block[] {
  let blocks = blocksCache.get(doc);
  if (!blocks) blocksCache.set(doc, (blocks = findBlocks(doc)));
  return blocks;
}

function findBlocks(doc: ProseMirrorNode): Block[] {
  const blocks: Block[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "image") {
      const src = String(node.attrs.src ?? "");
      const alt = String(node.attrs.alt ?? "");
      // Images stand alone: the same file, caption and alt text on both sides is the same image.
      const text = "\ufffc" + JSON.stringify([src, alt, node.attrs.title ?? ""]);
      blocks.push({ text, tokens: [], image: { src, alt }, start: pos, end: pos + node.nodeSize, before: pos, after: pos + node.nodeSize });
      return false;
    }
    if (!node.isTextblock) return true;
    // One character per inline atom, so an offset in the text is an offset in the document.
    const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
    const tokens = [...text.matchAll(TOKEN)].map(m => ({ s: m[0], from: m.index!, to: m.index! + m[0].length }));
    blocks.push({ text, tokens, start: pos + 1, end: pos + 1 + node.content.size, before: pos, after: pos + node.nodeSize, ...(node.type.name === "heading" ? { headingLevel: node.attrs.level } : {}) });
    return false;
  });
  return blocks;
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

/** Share of words two paragraphs have in common, from 0 to 1. */
function likeness(a: Block, b: Block) {
  if (a.image || b.image) return a.text === b.text ? 1 : 0;
  if (!a.tokens.length && !b.tokens.length) return 1;
  // Every pair of paragraphs in a stretch is compared, so each one's word counts are made once.
  const [small, large] = [counted(a), counted(b)].sort((x, y) => x.size - y.size);
  let shared = 0;
  for (const [word, count] of small) shared += Math.min(count, large.get(word) ?? 0);
  return (2 * shared) / (a.tokens.length + b.tokens.length);
}

function counted(block: Block) {
  if (!block.counts) {
    block.counts = new Map();
    for (const t of block.tokens) block.counts.set(t.s, (block.counts.get(t.s) ?? 0) + 1);
  }
  return block.counts;
}

type Step = { old?: number; new?: number };

/** Lines up two runs of paragraphs: paragraphs alike enough are paired, the rest stand alone. */
function alignBlocks(a: Block[], b: Block[]): Step[] {
  const steps: Step[] = [];
  const n = a.length;
  const m = b.length;
  if (n * m > 40_000) {
    a.forEach((_, i) => steps.push({ old: i }));
    b.forEach((_, j) => steps.push({ new: j }));
    return steps;
  }
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  const like = new Float64Array(n * m);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const s = likeness(a[i], b[j]);
      like[i * m + j] = s;
      const pair = s >= SAME_PARAGRAPH ? best[(i + 1) * width + j + 1] + s : -1;
      best[i * width + j] = Math.max(best[(i + 1) * width + j], best[i * width + j + 1], pair);
    }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && like[i * m + j] >= SAME_PARAGRAPH && best[i * width + j] === best[(i + 1) * width + j + 1] + like[i * m + j]) {
      steps.push({ old: i++, new: j++ });
    } else if (i < n && (j >= m || best[i * width + j] === best[(i + 1) * width + j])) steps.push({ old: i++ });
    else steps.push({ new: j++ });
  }
  return steps;
}

/**
 * What changed in the words of the text, from oldDoc to newDoc. Paragraphs that are
 * the same on both sides anchor the comparison. Between them, paragraphs that are
 * alike are compared word by word and the others count as removed or added whole.
 * Formatting-only changes are not reported.
 */
export function diffDocs(oldDoc: ProseMirrorNode, newDoc: ProseMirrorNode): DocDiff {
  const oldBlocks = blocksOf(oldDoc);
  const newBlocks = blocksOf(newDoc);
  const changes: Change[] = [];
  let added = 0;
  let deleted = 0;
  const countWords = (tokens: Token[]) => tokens.filter(t => WORD.test(t.s)).length;

  // A removed paragraph is drawn just before the paragraph of the new text that follows it.
  const blockPos = (index: number) =>
    index < newBlocks.length ? newBlocks[index].before : newBlocks.length ? newBlocks[newBlocks.length - 1].after : 0;

  function addedTokens(block: Block, tokens: Token[]) {
    if (block.image) {
      added++;
      changes.push({ kind: "added", from: block.before, to: block.after, block: true });
      return;
    }
    let current: { from: number; to: number } | null = null;
    const flush = () => {
      if (current) changes.push({ kind: "added", from: block.start + current.from, to: block.start + current.to });
      current = null;
    };
    for (const t of tokens) {
      if (WORD.test(t.s)) added++;
      if (current && block.text.slice(current.to, t.from).trim() === "") current.to = t.to;
      else {
        flush();
        current = { from: t.from, to: t.to };
      }
    }
    flush();
  }

  function compareBlocks(a: Block, b: Block) {
    const pairs = commonPairs(a.tokens.map(t => t.s), b.tokens.map(t => t.s));
    const fresh: Token[] = [];
    let i = 0;
    let j = 0;
    for (const [pi, pj] of [...pairs, [a.tokens.length, b.tokens.length] as [number, number]]) {
      if (i < pi) {
        const gone = a.tokens.slice(i, pi);
        deleted += countWords(gone);
        const pos = j < b.tokens.length ? b.start + b.tokens[j].from : b.end;
        changes.push({ kind: "deleted", pos, text: a.text.slice(gone[0].from, gone[gone.length - 1].to), block: false });
      }
      for (let k = j; k < pj; k++) fresh.push(b.tokens[k]);
      i = pi + 1;
      j = pj + 1;
    }
    addedTokens(b, fresh);
  }

  function compareGap(oldFrom: number, oldTo: number, newFrom: number, newTo: number) {
    const a = oldBlocks.slice(oldFrom, oldTo);
    const b = newBlocks.slice(newFrom, newTo);
    let cursor = newFrom;
    for (const step of alignBlocks(a, b)) {
      if (step.old !== undefined && step.new !== undefined) compareBlocks(a[step.old], b[step.new]);
      else if (step.old !== undefined) {
        const block = a[step.old];
        if (block.image) {
          deleted++;
          changes.push({ kind: "deleted", pos: blockPos(cursor), text: block.image.alt || block.image.src, block: true, image: block.image });
          continue;
        }
        deleted += countWords(block.tokens);
        if (block.text.trim()) changes.push({ kind: "deleted", pos: blockPos(cursor), text: block.text, block: true, ...(block.headingLevel ? { headingLevel: block.headingLevel } : {}) });
      } else addedTokens(b[step.new!], b[step.new!].tokens);
      if (step.new !== undefined) cursor++;
    }
  }

  const anchors = commonPairs(oldBlocks.map(b => b.text), newBlocks.map(b => b.text));
  let oi = 0;
  let ni = 0;
  for (const [ai, aj] of [...anchors, [oldBlocks.length, newBlocks.length] as [number, number]]) {
    if (oi < ai || ni < aj) compareGap(oi, ai, ni, aj);
    oi = ai + 1;
    ni = aj + 1;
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
