import type { Editor } from "@tiptap/core";
import { activeHeading, depths, headings, type Heading } from "./toc";
import "./toc-ui.css";

// A scrolled-to heading sits this far below the top of the window.
const SCROLL_MARGIN = 84;
const READING_LINE = 0.3;
const SETTLE_MS = 140;

export function mountToc(editor: Editor) {
  const root = document.createElement("nav");
  root.className = "toc";
  root.setAttribute("aria-label", "Table of contents");
  root.hidden = true;
  const ticks = document.createElement("div");
  ticks.className = "toc-ticks";
  ticks.setAttribute("aria-hidden", "true");
  const card = document.createElement("div");
  card.className = "toc-card";
  root.append(ticks, card);
  document.body.append(root);

  let list: Heading[] = [];
  let doc = editor.state.doc;
  let active = -1;
  // The heading just clicked stays current while the page scrolls to it.
  let pinned: number | undefined;
  let settle: number | undefined;
  let frame = 0;
  let flash: HTMLElement | undefined;

  const element = (heading: Heading) => editor.view.nodeDOM(heading.pos) as HTMLElement | null;

  function build() {
    list = headings(doc);
    root.hidden = !list.length;
    ticks.replaceChildren();
    card.replaceChildren();
    const nesting = list.length ? depths(list) : [];
    list.forEach((heading, index) => {
      const tick = document.createElement("span");
      tick.className = "toc-tick";
      tick.dataset.depth = String(Math.min(nesting[index], 3));
      ticks.append(tick);
      const item = document.createElement("button");
      item.type = "button";
      item.className = "toc-item";
      item.dataset.depth = String(Math.min(nesting[index], 3));
      item.textContent = heading.text;
      item.title = heading.text;
      item.addEventListener("click", () => go(index));
      card.append(item);
    });
    active = -1;
    update();
  }

  function mark(index: number) {
    if (index === active) return;
    active = index;
    ticks.querySelectorAll(".toc-tick").forEach((tick, i) => tick.classList.toggle("current", i === index));
    card.querySelectorAll(".toc-item").forEach((item, i) => {
      item.classList.toggle("current", i === index);
      if (i === index) item.setAttribute("aria-current", "location");
      else item.removeAttribute("aria-current");
    });
  }

  function update() {
    frame = 0;
    if (!list.length) return;
    if (pinned !== undefined) return mark(pinned);
    const scroller = document.scrollingElement ?? document.documentElement;
    const atEnd = scroller.scrollTop + window.innerHeight >= scroller.scrollHeight - 2;
    const line = atEnd ? window.innerHeight : window.innerHeight * READING_LINE;
    // The top of the page is the start of the document, even when later headings are already on screen.
    mark(scroller.scrollTop <= 0 ? 0 : activeHeading(list.map(heading => element(heading)?.getBoundingClientRect().top ?? Infinity), line));
  }

  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };

  function highlight(target: HTMLElement) {
    flash?.remove();
    const rect = target.getBoundingClientRect();
    flash = document.createElement("div");
    flash.className = "toc-flash";
    Object.assign(flash.style, {
      top: `${rect.top + window.scrollY - 3}px`,
      left: `${rect.left + window.scrollX - 8}px`,
      width: `${rect.width + 16}px`,
      height: `${rect.height + 6}px`,
    });
    const mine = flash;
    mine.addEventListener("animationend", () => mine.remove());
    document.body.append(mine);
  }

  function go(index: number) {
    const target = element(list[index]);
    if (!target) return;
    pinned = index;
    mark(index);
    window.clearTimeout(settle);
    settle = window.setTimeout(release, SETTLE_MS);
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - SCROLL_MARGIN, behavior: smooth ? "smooth" : "auto" });
    highlight(target);
  }

  function release() {
    pinned = undefined;
    settle = undefined;
    schedule();
  }

  const onScroll = () => {
    if (pinned !== undefined) {
      window.clearTimeout(settle);
      settle = window.setTimeout(release, SETTLE_MS);
    }
    schedule();
  };

  // A click must neither take focus from the editor nor keep the card open afterwards.
  card.addEventListener("mousedown", event => event.preventDefault());

  // The open card shows the current section without the reader having to look for it.
  root.addEventListener("mouseenter", () => {
    const current = card.querySelector<HTMLElement>(".toc-item.current");
    if (current) card.scrollTop = current.offsetTop - (card.clientHeight - current.offsetHeight) / 2;
  });

  const onTransaction = () => {
    if (editor.state.doc === doc) return;
    doc = editor.state.doc;
    build();
  };
  editor.on("transaction", onTransaction);
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", schedule);
  build();

  return {
    destroy() {
      editor.off("transaction", onTransaction);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      flash?.remove();
      root.remove();
    },
  };
}
