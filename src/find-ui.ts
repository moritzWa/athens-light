import type { Editor } from "@tiptap/core";
import { findKey } from "./find";
import "./find-ui.css";

const ICONS = {
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>',
  down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
};
const TITLEBAR = 38;

export function mountFind(editor: Editor) {
  const root = document.createElement("div");
  root.className = "find-bar";
  root.setAttribute("role", "search");
  root.setAttribute("aria-label", "Find in document");
  root.hidden = true;

  const field = document.createElement("div");
  field.className = "find-field";
  const input = document.createElement("input");
  input.className = "find-input";
  input.placeholder = "Find in page";
  input.setAttribute("aria-label", "Find in page");
  input.spellcheck = false;
  input.autocomplete = "off";
  const count = document.createElement("span");
  count.className = "find-count";
  count.setAttribute("role", "status");
  field.append(input, count);

  function button(label: string, html: string, action: () => void) {
    const element = document.createElement("button");
    element.type = "button";
    element.innerHTML = html;
    element.title = label;
    element.setAttribute("aria-label", label);
    element.addEventListener("click", action);
    return element;
  }
  const caseButton = button("Match case", "Aa", () => {
    editor.view.dispatch(editor.state.tr.setMeta(findKey, { caseSensitive: !state().caseSensitive }));
  });
  caseButton.classList.add("find-case");
  const previous = button("Previous match (⇧⌘G)", ICONS.up, () => step(-1));
  const next = button("Next match (⌘G)", ICONS.down, () => step(1));
  const close = button("Close (Esc)", ICONS.close, () => hide(true));
  root.append(field, caseButton, previous, next, close);
  // Clicking a button must not take focus from the search field.
  root.addEventListener("mousedown", event => { if (event.target !== input) event.preventDefault(); });
  document.body.append(root);

  const state = () => findKey.getState(editor.state)!;

  function reveal(range: { from: number; to: number } | undefined) {
    if (!range) return;
    const top = editor.view.coordsAtPos(range.from).top;
    const bottom = editor.view.coordsAtPos(range.to).bottom;
    const margin = TITLEBAR + 24;
    if (top < margin || bottom > window.innerHeight - margin) window.scrollBy({ top: (top + bottom) / 2 - window.innerHeight / 2 });
  }

  function step(direction: 1 | -1) {
    const { matches, current } = state();
    if (!matches.length) return;
    editor.view.dispatch(editor.state.tr.setMeta(findKey, { current: (current + direction + matches.length) % matches.length }));
  }

  let shown: { query: string; current: number } | undefined;
  function render() {
    const { query, caseSensitive, matches, current } = state();
    caseButton.setAttribute("aria-pressed", String(caseSensitive));
    count.textContent = !query ? "" : matches.length ? `${current + 1}/${matches.length}` : "No results";
    count.classList.toggle("empty", !!query && !matches.length);
    previous.disabled = next.disabled = !matches.length;
    if (root.hidden) return;
    // Only moving to a different match scrolls, so typing in the document does not tug the page.
    if (matches.length && (shown?.query !== query || shown.current !== current)) reveal(matches[current]);
    shown = { query, current };
  }

  function show() {
    const selected = editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, " ");
    if (selected && selected.length <= 120 && !editor.state.selection.empty) {
      input.value = selected;
      editor.view.dispatch(editor.state.tr.setMeta(findKey, { query: selected }));
    } else if (input.value && input.value !== state().query) {
      editor.view.dispatch(editor.state.tr.setMeta(findKey, { query: input.value }));
    }
    root.hidden = false;
    // Restart the entrance each time the bar opens.
    root.classList.remove("open");
    void root.offsetWidth;
    root.classList.add("open");
    shown = undefined;
    render();
    input.focus();
    input.select();
  }

  function hide(select: boolean) {
    if (root.hidden) return;
    const { matches, current } = state();
    const match = matches[current];
    root.hidden = true;
    editor.view.dispatch(editor.state.tr.setMeta(findKey, { query: "" }));
    // Leave the caret on the match, so editing carries on from where the search ended.
    if (select && match) editor.chain().setTextSelection(match).focus().run();
    else editor.commands.focus();
  }

  input.addEventListener("input", () => {
    editor.view.dispatch(editor.state.tr.setMeta(findKey, { query: input.value }));
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
    else if (event.key === "Escape") { event.preventDefault(); hide(true); }
  });

  const onKey = (event: KeyboardEvent) => {
    if (!event.metaKey || event.altKey || event.ctrlKey) return;
    const key = event.key.toLowerCase();
    if (key === "f" && !event.shiftKey) {
      event.preventDefault();
      show();
    } else if (key === "g" && !root.hidden) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  };
  // The capture phase gets it before reader mode or the editor treat the key as theirs.
  window.addEventListener("keydown", onKey, true);
  editor.on("transaction", render);
  render();

  return { destroy: () => { window.removeEventListener("keydown", onKey, true); editor.off("transaction", render); root.remove(); } };
}
