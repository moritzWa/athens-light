import { getSchema } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import { EditorState } from "@tiptap/pm/state";
import { Slice, type Node as Doc } from "@tiptap/pm/model";
import { ReplaceStep } from "@tiptap/pm/transform";
import { documentExtensions } from "./document-extensions";
import { FootnoteOrder } from "./footnote-order";
import { diffDocs } from "./agent-diff";
import { editLines, localTitle } from "./edit-title";
import { splitFrontMatter } from "./frontmatter";

// This module runs only in a worker. No Editor, window or editor decorations are created here.
const schema = getSchema(documentExtensions);
const parser = new MarkdownManager({ extensions: documentExtensions });
const plugins = (FootnoteOrder.config.addProseMirrorPlugins as Function).call({});
const parsed = new Map<string, Doc>();
function parse(hash: string, text: string) {
  let doc = parsed.get(hash);
  if (doc) return doc;
  doc = schema.nodeFromJSON(parser.parse(splitFrontMatter(text).body));
  const state = EditorState.create({ doc, plugins });
  doc = state.apply(state.tr.step(new ReplaceStep(0, 0, Slice.empty)).setMeta("preventUpdate", true)).doc;
  parsed.set(hash, doc);
  if (parsed.size > 8) parsed.delete(parsed.keys().next().value!);
  return doc;
}
export type ComputeJob =
  | { kind: "summary"; before: string; after: string; from: string; to: string }
  | { kind: "compare"; before: string; from: string; current: any };
export function compute(job: ComputeJob) {
  const before = parse(job.before, job.from);
  if (job.kind === "compare") return diffDocs(before, schema.nodeFromJSON(job.current));
  const after = parse(job.after, job.to);
  const result = diffDocs(before, after);
  const from = splitFrontMatter(job.from).body, to = splitFrontMatter(job.to).body;
  return { added: result.added, deleted: result.deleted, fallback: localTitle(from, to), prompt: editLines(from, to) };
}
