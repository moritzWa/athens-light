import { Extension, type Editor } from "@tiptap/core";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ReplaceStep } from "@tiptap/pm/transform";
import { EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { changeRegions, diffDocs, type Change, type DocDiff } from "./agent-diff";
import { splitFrontMatter } from "./frontmatter";
import { entryId, type Entry, type ExplicitName, type FileHistory } from "./history";
import { imageUrl } from "./images";
import { mountDiffMinimap } from "./diff-minimap";
import { editTitle } from "./edit-title";

// The Changes button shows for this long after the last outside write.
export const EXPIRY_MS = 24 * 60 * 60_000;
const MENU_ROWS = 15;
// Edits named at the same time.
const NAMING = 3;

/** "9:43 PM", with the day when it was not today. */
export function whenLabel(at: number, now = Date.now()): string {
  const time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(at) === day(now)) return time;
  if (day(at) === day(now - 24 * 60 * 60_000)) return "yesterday " + time;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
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

function decorate(editor: Editor, changes: Change[]) {
  const doc = editor.state.doc;
  const size = doc.content.size;
  const list: Decoration[] = [];
  for (const change of changes) {
    if (change.kind === "added") {
      if (change.from < change.to && change.to <= size) {
        list.push(change.block ? Decoration.node(change.from, change.to, { class: "agent-added-image" }) : Decoration.inline(change.from, change.to, { class: "agent-added" }));
      }
    } else if (change.pos <= size) {
      const { text, block, image } = change;
      list.push(
        Decoration.widget(
          change.pos,
          () => {
            const element = document.createElement(block ? "div" : "span");
            element.className = block ? "agent-deleted-block" : "agent-deleted";
            element.contentEditable = "false";
            if (image) {
              element.classList.add("agent-deleted-image");
              const url = imageUrl(editor, image.src);
              const missing = () => {
                element.replaceChildren();
                element.textContent = "Removed image: " + text;
              };
              if (url) {
                const picture = document.createElement("img");
                picture.alt = image.alt;
                picture.draggable = false;
                picture.addEventListener("error", missing);
                picture.src = url;
                element.append(picture);
              } else missing();
            } else element.textContent = text;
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
  history: FileHistory;
  // Saves pending edits first, and throws when that is not possible.
  flush: () => Promise<void>;
  // Whether the file may be edited at all (not for files with syntax the app cannot save).
  canEdit: () => boolean;
  // A short name for an edit from the lines it removed and added; null when no model is set up.
  describe: (diff: string) => Promise<string | null>;
  // Writes the texts, oldest first, where the user chooses.
  exportVersions: (versions: { at: number; message: string; text: string }[]) => Promise<unknown>;
};

/**
 * A Changes button at the top right after another program rewrote the open file. It marks what was
 * added and removed since then, and a menu reaches back to earlier edits.
 */
export function mountAgentDiff(header: HTMLElement, { editor, history, flush, canEdit, describe, exportVersions }: Options) {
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
  const since = document.createElement("span");
  since.className = "changes-since";
  const position = document.createElement("span");
  position.className = "changes-position";
  position.setAttribute("role", "status");
  nav.append(since, step("Previous change", "↑", -1), position, step("Next change", "↓", 1));
  const toggle = document.createElement("button");
  toggle.id = "changes-button";
  toggle.type = "button";
  toggle.setAttribute("aria-pressed", "false");
  const label = document.createElement("span");
  label.textContent = "Changes";
  const added = document.createElement("span");
  added.className = "changes-added";
  const removed = document.createElement("span");
  removed.className = "changes-removed";
  toggle.append(label, added, removed);
  const more = document.createElement("button");
  more.id = "changes-more";
  more.type = "button";
  more.textContent = "▾";
  more.hidden = true;
  more.title = "Earlier edits";
  more.setAttribute("aria-label", "Earlier edits");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  cluster.append(nav, toggle, more);
  header.append(cluster);

  const menu = document.createElement("div");
  menu.id = "changes-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Earlier edits");
  menu.hidden = true;
  document.body.append(menu);

  let entries: Entry[] = [];
  // The edit to compare against, by when it began; the newest one when unset or gone.
  let selectedAt: number | null = null;
  let diff: DocDiff | null = null;
  let regions: number[] = [];
  let index = 0;
  let open = false;
  let menuOpen = false;
  let seq = 0;
  let minimap: ReturnType<typeof mountDiffMinimap> | null = null;
  const navigated = (top: number) => {
    if (regions.length) {
      index = regions.reduce((best, pos, i) =>
        Math.abs(editor.view.coordsAtPos(pos).top + window.scrollY - top) <
        Math.abs(editor.view.coordsAtPos(regions[best]).top + window.scrollY - top) ? i : best, 0);
      render();
    }
  };

  const cache: { doc: ProseMirrorNode | null; byHash: Map<string, DocDiff | null> } = { doc: null, byHash: new Map() };

  const selected = () => entries.find(entry => entry.at === selectedAt) ?? entries[0];

  const parse = (markdown: string) => {
    try {
      const json = editor.markdown?.parse(markdown);
      return json ? editor.schema.nodeFromJSON(json) : null;
    } catch {
      return null;
    }
  };

  // The editor moves footnote definitions to the end and orders them by reference when it loads a file.
  // The old text gets the same treatment, or every definition would count as moved.
  const arranged = (doc: ProseMirrorNode) => {
    try {
      const state = EditorState.create({ doc, plugins: editor.state.plugins });
      // An empty step is enough to make the plugins arrange the document; replacing all of it would map every plugin's state across it.
      return state.apply(state.tr.step(new ReplaceStep(0, 0, Slice.empty)).setMeta("preventUpdate", true)).doc;
    } catch {
      return doc;
    }
  };

  /** What changed from the text an entry holds to the document now; null when nothing did. */
  async function compare(entry: Entry | undefined): Promise<DocDiff | null> {
    if (!entry) return null;
    const doc = editor.state.doc;
    // Documents never change in place, so a result stays right for as long as the editor holds the same one.
    if (cache.doc !== doc) {
      cache.doc = doc;
      cache.byHash.clear();
    }
    if (cache.byHash.has(entry.before)) return cache.byHash.get(entry.before)!;
    const text = await history.text(entry.before);
    const before = text === null ? null : parse(splitFrontMatter(text).body);
    if (!before) return null;
    const result = diffDocs(arranged(before), doc);
    const found = result.changes.length ? result : null;
    if (cache.doc === doc) cache.byHash.set(entry.before, found);
    return found;
  }

  const paint = (set: DecorationSet) => editor.view.dispatch(editor.state.tr.setMeta(agentDiffKey, set).setMeta("addToHistory", false));

  function render() {
    const entry = selected();
    const visible = !!diff && !!entry;
    cluster.hidden = !visible;
    header.classList.toggle("has-changes", visible);
    nav.hidden = !open;
    if (open) {
      minimap ??= mountDiffMinimap(editor, navigated);
      minimap.setOpen(true);
    } else {
      minimap?.destroy();
      minimap = null;
    }
    toggle.setAttribute("aria-pressed", String(open));
    more.hidden = !visible || entries.length < 2;
    if (diff && entry) {
      added.textContent = "+" + diff.added;
      removed.textContent = "−" + diff.deleted;
      toggle.title = "Show what changed since " + whenLabel(entry.at) + " (⇧⌘D)";
      since.textContent = "since " + whenLabel(entry.at);
    }
    position.textContent = regions.length ? Math.min(index + 1, regions.length) + " of " + regions.length : "";
    header.style.setProperty("--changes-offset", visible ? cluster.offsetWidth + 10 + "px" : "0px");
  }

  /** Compare again against the document as it is now, and redraw if the view is open. */
  async function sync() {
    const mine = ++seq;
    entries = history.entries();
    const recent = entries.length > 0 && Date.now() - entries[0].last < EXPIRY_MS;
    const result = recent ? await compare(selected()) : null;
    if (mine !== seq) return;
    diff = result;
    regions = result ? changeRegions(editor.state.doc, result.changes) : [];
    if (!result) {
      if (open) close(false);
      closeMenu();
    } else if (open) {
      editor.setEditable(false, false);
      paint(decorate(editor, result.changes));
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
    if (open) return;
    try {
      await flush();
    } catch {
      return;
    }
    await sync();
    if (!diff) return;
    open = true;
    editor.setEditable(false, false);
    paint(decorate(editor, diff.changes));
    // Reserve the minimap gutter before measuring the newly wrapped document.
    render();
    // Start at the first change on or below the top of the window.
    index = Math.max(0, regions.findIndex(pos => editor.view.coordsAtPos(pos).top >= 60));
    reveal(regions[index]);
    render();
  }

  async function choose(entry: Entry) {
    closeMenu();
    selectedAt = entry.at;
    if (open) {
      await sync();
      index = 0;
      if (regions.length) reveal(regions[0]);
      render();
    } else await show();
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menu.hidden = true;
    more.setAttribute("aria-expanded", "false");
  }

  async function openMenu() {
    menuOpen = true;
    // Names made since the last comparison are in the history's entries.
    entries = history.entries();
    explicit = await history.names();
    if (!menuOpen) return;
    more.setAttribute("aria-expanded", "true");
    menu.replaceChildren();
    const rect = cluster.getBoundingClientRect();
    menu.style.right = Math.max(8, window.innerWidth - rect.right) + "px";
    menu.hidden = false;
    const current = selected();
    const stats = new Map<Entry, HTMLElement>();
    const names = new Map<Entry, HTMLElement>();
    const shown = entries.slice(0, MENU_ROWS);
    for (const entry of shown) {
      const row = document.createElement("button");
      row.type = "button";
      row.setAttribute("role", "menuitemradio");
      row.setAttribute("aria-checked", String(entry === current));
      const label = document.createElement("span");
      label.className = "changes-label";
      const name = document.createElement("span");
      name.className = "changes-name";
      const named = isNamed(entry);
      name.textContent = named ? nameOf(entry) : "Naming…";
      if (named) name.title = nameNote(entry);
      else name.classList.add("changes-pending");
      const when = document.createElement("span");
      when.className = "changes-when";
      when.textContent = "Since " + whenLabel(entry.at);
      label.append(name, when);
      const stat = document.createElement("span");
      stat.className = "changes-stat";
      row.append(label, stat);
      row.addEventListener("click", () => void choose(entry));
      stats.set(entry, stat);
      if (!named) names.set(entry, name);
      menu.append(row);
    }
    const exporter = document.createElement("button");
    exporter.type = "button";
    exporter.className = "changes-export";
    exporter.textContent = "Export history as a git repository…";
    exporter.addEventListener("click", () => void exportHistory());
    menu.append(exporter);

    // Names are what the list is for, so they come first and are made while the numbers are worked out.
    void nameEdits(names);
    for (const [entry, stat] of stats) {
      // Let the window draw and answer clicks between the comparisons.
      await new Promise<void>(resolve => setTimeout(resolve));
      const result = await compare(entry);
      if (!menuOpen) return;
      if (!result) {
        stat.textContent = "no change";
        continue;
      }
      stat.replaceChildren();
      const plus = document.createElement("span");
      plus.className = "changes-added";
      plus.textContent = "+" + result.added;
      const minus = document.createElement("span");
      minus.className = "changes-removed";
      minus.textContent = "−" + result.deleted;
      stat.append(plus, " ", minus);
    }

  }

  // Names given on purpose (by an agent, say). They come first, and the model never renames those edits.
  let explicit = new Map<string, ExplicitName>();
  const explicitName = (entry: Entry) => explicit.get(entryId(entry));
  const isNamed = (entry: Entry) => !!explicitName(entry) || (entry.title !== undefined && entry.titleLast === entry.last);
  const nameOf = (entry: Entry) => explicitName(entry)?.name ?? entry.title!;
  const nameNote = (entry: Entry) => {
    const given = explicitName(entry);
    return given ? "Named by " + given.by : "Named automatically";
  };

  /** The text an edit led to: what the next newer edit started from, or the file as the app last saw it. */
  const resultOf = (entry: Entry) => {
    const index = entries.indexOf(entry);
    return index === 0 ? history.known() : entries[index - 1]?.before ?? null;
  };

  /** A name for the edit, and the text it led to. A name from the model is kept in the history. */
  async function nameEdit(entry: Entry): Promise<{ title: string; text: string | null }> {
    const after = resultOf(entry);
    const [from, to] = await Promise.all([history.text(entry.before), after ? history.text(after) : null]);
    if (from === null || to === null) return { title: "Edit", text: to };
    if (isNamed(entry)) return { title: nameOf(entry), text: to };
    const { title, model } = await editTitle(splitFrontMatter(from).body, splitFrontMatter(to).body, describe);
    if (model) await history.title(entry.at, entry.last, title).catch(() => {});
    return { title, text: to };
  }

  /** Runs `work` on the items, a few at a time. */
  async function inParallel<T>(items: T[], work: (item: T) => Promise<void>, stop: () => boolean = () => false) {
    const queue = [...items];
    const worker = async () => {
      for (let item = queue.shift(); item !== undefined && !stop(); item = queue.shift()) await work(item);
    };
    await Promise.all(Array.from({ length: NAMING }, worker));
  }

  /** Gives the edits without a name one, a few at a time, as the model answers. */
  async function nameEdits(names: Map<Entry, HTMLElement>) {
    await inParallel([...names.keys()], async entry => {
      const { title } = await nameEdit(entry);
      const element = names.get(entry)!;
      element.textContent = title;
      element.classList.remove("changes-pending");
      element.title = nameNote(entry);
    }, () => !menuOpen);
  }

  /** Every recorded text with the name of the edit that led to it, oldest first, as a git repository. */
  async function exportHistory() {
    closeMenu();
    try {
      await flush();
      entries = history.entries();
      explicit = await history.names();
      const all = [...entries];
      const versions: { at: number; message: string; text: string }[] = [];
      const oldest = all[all.length - 1];
      if (!oldest) return;
      const start = await history.text(oldest.before);
      if (start !== null) versions.push({ at: oldest.at, message: "Version before the first recorded edit", text: start });
      const results = new Map<Entry, { title: string; text: string | null }>();
      await inParallel(all, async entry => void results.set(entry, await nameEdit(entry)));
      for (const entry of [...all].reverse()) {
        const result = results.get(entry)!;
        if (result.text !== null) versions.push({ at: entry.last, message: result.title, text: result.text });
      }
      await exportVersions(versions);
    } catch (error) {
      console.warn("Could not export the edit history", error);
    }
  }

  const flip = () => (open ? close() : show());
  toggle.addEventListener("click", () => void flip());
  more.addEventListener("click", () => (menuOpen ? closeMenu() : void openMenu()));
  const outside = (event: PointerEvent) => {
    if (menuOpen && !menu.contains(event.target as Node) && !more.contains(event.target as Node)) closeMenu();
  };
  document.addEventListener("pointerdown", outside, true);

  // The button goes away on its own once the last edit is more than a day old.
  const expiry = window.setInterval(() => {
    if (entries.length && !open && Date.now() - entries[0].last > EXPIRY_MS) void sync();
  }, 30_000);
  void sync();

  return {
    /** The file was rewritten from outside: it held "before", and the window now shows "after". */
    async record(before: string, after: string, own = false) {
      if (before === after) return;
      try {
        await history.wrote(before, after, own);
      } catch (error) {
        console.warn("Could not record the outside edit", error);
      }
      selectedAt = null;
      await sync();
    },
    isOpen: () => open,
    handleKey(event: KeyboardEvent) {
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey && event.key.toLowerCase() === "d") {
        if (!diff && !open) return false;
        void flip();
        return true;
      }
      if (menuOpen && event.key === "Escape" && plain) {
        closeMenu();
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
      minimap?.destroy();
      window.clearInterval(expiry);
      document.removeEventListener("pointerdown", outside, true);
      cluster.remove();
      menu.remove();
      header.classList.remove("has-changes");
    },
  };
}
