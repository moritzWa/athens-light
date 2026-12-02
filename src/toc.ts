import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export type Heading = { pos: number; level: number; text: string };

/** The headings of the document in order, skipping empty ones. `pos` is where each heading node starts. */
export function headings(doc: ProseMirrorNode): Heading[] {
  const found: Heading[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      if (text) found.push({ pos, level: node.attrs.level, text });
      return false;
    }
    return !node.isTextblock;
  });
  return found;
}

/** How far each heading is nested, counted from the shallowest heading level in the document. */
export function depths(list: Heading[]): number[] {
  const top = Math.min(...list.map(heading => heading.level));
  return list.map(heading => heading.level - top);
}

/** The section being read: the last heading whose top has reached `line`, or the first one before any has. */
export function activeHeading(tops: number[], line: number): number {
  let active = 0;
  tops.forEach((top, index) => { if (top <= line) active = index; });
  return active;
}
