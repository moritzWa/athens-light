import { summarizeChanges } from "./commit-message";

const LINE_LIMIT = 240;
const TEXT_LIMIT = 11_000;

const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);

/** The lines an edit removed and added, for a model to name it. Order is dropped, so long essays stay cheap. */
export function editLines(before: string, after: string): string {
  const spare = new Map<string, number>();
  for (const line of lines(before)) spare.set(line, (spare.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of lines(after)) {
    const left = spare.get(line) ?? 0;
    if (left > 0) spare.set(line, left - 1);
    else added.push(line);
  }
  const removed: string[] = [];
  for (const [line, count] of spare) for (let i = 0; i < count; i++) removed.push(line);
  const cut = (line: string) => (line.length > LINE_LIMIT ? line.slice(0, LINE_LIMIT) + "…" : line);
  // Both sides get half of the room, so a huge deletion does not hide the additions.
  const take = (prefix: string, list: string[]) => {
    const out: string[] = [];
    let size = 0;
    for (const line of list) {
      const text = prefix + cut(line);
      if (size + text.length > TEXT_LIMIT / 2) break;
      out.push(text);
      size += text.length + 1;
    }
    return out;
  };
  return [...take("- ", removed), ...take("+ ", added)].join("\n");
}

/** A name for an edit without a model: how many words went and came, and under which heading. */
export const localTitle = (before: string, after: string) => summarizeChanges(before, after, "this file");

/** The name a model gives the edit, or the local summary when no model is available or it fails. */
export async function editTitle(
  before: string,
  after: string,
  ask: (diff: string) => Promise<string | null>,
): Promise<{ title: string; model: boolean }> {
  try {
    const diff = editLines(before, after);
    const reply = diff ? await ask(diff) : null;
    const named = typeof reply === "string" ? reply.trim() : "";
    if (named) return { title: named, model: true };
  } catch {
    /* The list keeps the local summary. */
  }
  return { title: localTitle(before, after), model: false };
}
