import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type FindMatch = { from: number; to: number };
export type FindState = { query: string; caseSensitive: boolean; matches: FindMatch[]; current: number; decorations: DecorationSet };
type FindChange = Partial<Pick<FindState, "query" | "caseSensitive" | "current">>;
export const findKey = new PluginKey<FindState>("find");

const fold = (text: string) => {
  const lower = text.toLowerCase();
  // A few letters change length when lowercased, which would shift every position after them.
  return lower.length === text.length ? lower : text;
};

/** Every place the query occurs in the document's text, in order. A match never spans two blocks. */
export function findMatches(doc: ProseMirrorNode, query: string, caseSensitive: boolean): FindMatch[] {
  if (!query) return [];
  const needle = caseSensitive ? query : fold(query);
  const matches: FindMatch[] = [];
  doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    let text = "";
    const pieces: { start: number; pos: number }[] = [];
    block.forEach((child, offset) => {
      if (child.isText) {
        pieces.push({ start: text.length, pos: blockPos + 1 + offset });
        text += child.text;
      } else text += "\n";
    });
    const haystack = caseSensitive ? text : fold(text);
    const positionOf = (index: number) => {
      let piece = pieces[0];
      for (const candidate of pieces) if (candidate.start <= index) piece = candidate;
      return piece.pos + index - piece.start;
    };
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
      matches.push({ from: positionOf(at), to: positionOf(at + needle.length - 1) + 1 });
    }
    return false;
  });
  return matches;
}

function build(doc: ProseMirrorNode, query: string, caseSensitive: boolean, current: number, from: number): FindState {
  const matches = findMatches(doc, query, caseSensitive);
  if (current < 0) current = Math.max(0, matches.findIndex(match => match.from >= from));
  current = matches.length ? Math.min(current, matches.length - 1) : 0;
  const decorations = DecorationSet.create(doc, matches.map((match, index) =>
    Decoration.inline(match.from, match.to, { class: index === current ? "find-match find-current" : "find-match" })));
  return { query, caseSensitive, matches, current, decorations };
}

export const Find = Extension.create({
  name: "find",
  addProseMirrorPlugins() {
    return [new Plugin<FindState>({
      key: findKey,
      state: {
        init: () => ({ query: "", caseSensitive: false, matches: [], current: 0, decorations: DecorationSet.empty }),
        apply(tr, previous, _old, state) {
          const change = tr.getMeta(findKey) as FindChange | undefined;
          if (!change && !tr.docChanged) return previous;
          const query = change?.query ?? previous.query;
          const caseSensitive = change?.caseSensitive ?? previous.caseSensitive;
          // A new search starts at the first match from the caret; an edit keeps the match you were on.
          const restart = change && (change.query !== undefined || change.caseSensitive !== undefined);
          const current = change?.current ?? (restart ? -1 : previous.current);
          return build(state.doc, query, caseSensitive, current, state.selection.from);
        },
      },
      props: { decorations: state => findKey.getState(state)?.decorations },
    })];
  },
});
