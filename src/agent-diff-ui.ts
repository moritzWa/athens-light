import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { changeRegions, diffDocs, type Change, type DocDiff } from "./agent-diff";
import { splitFrontMatter } from "./frontmatter";

// Outside writes this close together are one edit: an agent often saves a file many times in a row.
export const QUIET_MS = 2 * 60_000;
// The Changes button goes away this long after the last outside write.
export const EXPIRY_MS = 30 * 60_000;

export type OutsideEdit = { baseline: string; at: number };

/** The edit to show after an outside write: it extends the running one, or starts a new one from the text before the write. */
export function mergeEdit(edit: OutsideEdit | null, baseline: string, now: number): OutsideEdit {
  return edit && now - edit.at < QUIET_MS ? { baseline: edit.baseline, at: now } : { baseline, at: now };
}

export const agentDiffKey = new PluginKey<DecorationSet>("agentDiff");

/** Draws the changes as decorations. They never touch the document, so nothing is saved or reloaded because of them. */
export const AgentDiffHighlight = Extension.create({
  name: "agentDiffHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: agentDiffKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const next = tr.getMeta(agentDiffKey);
            return next !== undefined ? next : set.map(tr.mapping, tr.doc);
          },
        },
        props: { decorations: state => agentDiffKey.getState(state) },
      }),
    ];
  },
});

function decorate(doc: ProseMirrorNode, changes: Change[]) {
  const size = doc.content.size;
  const list: Decoration[] = [];
  for (const change of changes) {
    if (change.kind === "added") {
      if (change.from < change.to && change.to <= size) list.push(Decoration.inline(change.from, change.to, { class: "agent-added" }));
    } else if (change.pos <= size) {
      const { text, block } = change;
      list.push(
        Decoration.widget(
          change.pos,
          () => {
            const element = document.createElement(block ? "div" : "span");
            element.className = block ? "agent-deleted-block" : "agent-deleted";
            element.contentEditable = "false";
            element.textContent = text;
            return element;
          },
          { side: -1, ignoreSelection: true },
        ),
      );
    }
  }
  return DecorationSet.create(doc, list);
}

type Options = {
  editor: Editor;
  // Saves pending edits first, and throws when that is not possible.
  flush: () => Promise<void>;
  // Whether the file may be edited at all (not for files with syntax the app cannot save).
  canEdit: () => boolean;
};

/** A Changes button at the top right after another program rewrote the open file. It marks what was added and removed. */
export function mountAgentDiff(header: HTMLElement, { editor, flush, canEdit }: Options) {
  const cluster = document.createElement("div");
  cluster.id = "changes";
  cluster.hidden = true;
  const nav = document.createElement("span");
  nav.className = "changes-nav";
  nav.hidden = true;
  const step = (label: string, text: string, delta: number) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.setAttribute("aria-label", label);
    button.title = label + " (⌥" + (delta > 0 ? "↓" : "↑") + ")";
    button.addEventListener("click", () => go(delta));
    return button;
  };
  const position = document.createElement("span");
  position.className = "changes-position";
  position.setAttribute("role", "status");
  nav.append(step("Previous change", "↑", -1), position, step("Next change", "↓", 1));
  const toggle = document.createElement("button");
  toggle.id = "changes-button";
  toggle.type = "button";
  toggle.setAttribute("aria-pressed", "false");
  toggle.title = "Show what the last outside edit changed (⇧⌘D)";
  const label = document.createElement("span");
  label.textContent = "Changes";
  const added = document.createElement("span");
  added.className = "changes-added";
  const removed = document.createElement("span");
  removed.className = "changes-removed";
  toggle.append(label, added, removed);
  cluster.append(nav, toggle);
  header.append(cluster);

  let edit: OutsideEdit | null = null;
  let diff: DocDiff | null = null;
  let regions: number[] = [];
  let index = 0;
  let open = false;

  const parse = (markdown: string) => {
    try {
      const json = editor.markdown?.parse(markdown);
      return json ? editor.schema.nodeFromJSON(json) : null;
    } catch {
      return null;
    }
  };

  function compute() {
    diff = null;
    regions = [];
    if (!edit) return false;
    const before = parse(edit.baseline);
    if (!before) return false;
    const result = diffDocs(before, editor.state.doc);
    if (!result.changes.length) return false;
    diff = result;
    regions = changeRegions(editor.state.doc, result.changes);
    return true;
  }

  const paint = (set: DecorationSet) => editor.view.dispatch(editor.state.tr.setMeta(agentDiffKey, set).setMeta("addToHistory", false));

  function render() {
    const visible = !!diff;
    cluster.hidden = !visible;
    header.classList.toggle("has-changes", visible);
    nav.hidden = !open;
    toggle.setAttribute("aria-pressed", String(open));
    if (diff) {
      added.textContent = "+" + diff.added;
      removed.textContent = "−" + diff.deleted;
    }
    position.textContent = regions.length ? Math.min(index + 1, regions.length) + " of " + regions.length : "";
    header.style.setProperty("--changes-offset", visible ? cluster.offsetWidth + 10 + "px" : "0px");
  }

  /** Recompute against the document as it is now, and redraw if the view is open. */
  function sync() {
    if (!compute()) {
      edit = null;
      if (open) close(false);
    } else if (open) {
      editor.setEditable(false, false);
      paint(decorate(editor.state.doc, diff!.changes));
      index = Math.min(index, regions.length - 1);
    }
    render();
  }

  function close(focus = true) {
    if (!open) return;
    open = false;
    paint(DecorationSet.empty);
    editor.setEditable(canEdit(), false);
    render();
    if (focus) editor.view.focus();
  }

  function reveal(pos: number) {
    const top = editor.view.coordsAtPos(Math.min(pos, editor.state.doc.content.size)).top;
    window.scrollBy({ top: top - window.innerHeight / 3 });
  }

  function go(delta: number) {
    if (!open || !regions.length) return;
    index = (index + delta + regions.length) % regions.length;
    reveal(regions[index]);
    render();
  }

  async function show() {
    if (open || !edit) return;
    try {
      await flush();
    } catch {
      return;
    }
    if (!compute()) {
      edit = null;
      render();
      return;
    }
    open = true;
    editor.setEditable(false, false);
    paint(decorate(editor.state.doc, diff!.changes));
    // Start at the first change on or below the top of the window.
    index = Math.max(0, regions.findIndex(pos => editor.view.coordsAtPos(pos).top >= 60));
    reveal(regions[index]);
    render();
  }

  const flip = () => (open ? close() : show());
  toggle.addEventListener("click", () => void flip());

  const expiry = window.setInterval(() => {
    if (edit && !open && Date.now() - edit.at > EXPIRY_MS) {
      edit = null;
      sync();
    }
  }, 30_000);

  return {
    /** The file was rewritten from outside: it held "before", and the window now shows "after". */
    record(before: string, after: string, now = Date.now()) {
      if (before === after) return;
      edit = mergeEdit(edit, splitFrontMatter(before).body, now);
      sync();
    },
    isOpen: () => open,
    handleKey(event: KeyboardEvent) {
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey && event.key.toLowerCase() === "d") {
        if (!edit && !open) return false;
        void flip();
        return true;
      }
      if (!open) return false;
      if (event.key === "Escape" && plain) {
        close();
        return true;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        go(event.key === "ArrowDown" ? 1 : -1);
        return true;
      }
      return false;
    },
    destroy() {
      window.clearInterval(expiry);
      cluster.remove();
      header.classList.remove("has-changes");
    },
  };
}
