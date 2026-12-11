import StarterKit from "@tiptap/starter-kit";
import { DocumentImage } from "./images";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import { Table, TableRow, TableHeader, TableCell } from "@tiptap/extension-table";
import { ColumnWidthTableView } from "./table-view";
import { CommentMarkdown, HtmlComment, InlineHtmlComment, CommentRangeMark, CommentFocus } from "./comments";
import { FootnoteReference, FootnoteDefinition } from "./footnotes";
import { FootnoteOrder, UnusedFootnote } from "./footnote-order";
import { SpeechHighlight } from "./speech-highlight";
import { AgentDiffHighlight } from "./agent-diff-ui";
import { Find } from "./find";

// Tiptap's task list tokenizer splits all the text that is left at every block it meets, which makes
// loading a long essay slow. Text that cannot start a task item is turned away before that.
const TASK_ITEM = /^(?:[^\S\n]*\n)*[^\S\n]*[-+*][^\S\n]+\[[ xX]\]/;
const taskTokenizer = TaskList.config.markdownTokenizer!;
const FastTaskList = TaskList.extend({
  markdownTokenizer: {
    ...taskTokenizer,
    tokenize(src, tokens, lexer) {
      return TASK_ITEM.test(src) ? taskTokenizer.tokenize(src, tokens, lexer) : undefined;
    },
  },
});

// Tiptap's table tokenizer also splits all the remaining text just to look at its first two lines.
const tableTokenizer = Table.config.markdownTokenizer!;
const FastTable = Table.extend({
  markdownTokenizer: {
    ...tableTokenizer,
    start(src) {
      const first = src.indexOf("\n");
      if (first < 0) return -1;
      const second = src.indexOf("\n", first + 1);
      return (tableTokenizer.start as (src: string) => number)(second < 0 ? src : src.slice(0, second));
    },
  },
});

export const extensions = [
  StarterKit.configure({ link: { openOnClick: false }, trailingNode: { notAfter: ["footnoteDefinition", "unusedFootnote"] } }),
  CommentMarkdown,
  HtmlComment,
  InlineHtmlComment,
  CommentRangeMark,
  CommentFocus,
  FootnoteReference,
  FootnoteDefinition,
  UnusedFootnote,
  FootnoteOrder,
  SpeechHighlight,
  AgentDiffHighlight,
  Find,
  DocumentImage,
  FastTaskList,
  TaskItem.configure({ nested: true }),
  FastTable.configure({ resizable: true, View: ColumnWidthTableView }),
  TableRow,
  TableHeader,
  TableCell,
];
