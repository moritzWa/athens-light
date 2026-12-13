import type { Editor } from "@tiptap/core";
import "./diff-minimap.css";

// Essays with more text than this are drawn as lines instead of words.
const COARSE_FROM = 30_000;

/** A projection of the rendered essay, not a second editor or a copy of its document. */
export function mountDiffMinimap(editor: Editor, navigated: (top: number) => void) {
  const root = document.createElement("nav");
  root.className = "diff-minimap";
  root.setAttribute("aria-label", "Changes overview");
  root.hidden = true;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  const marks = document.createElement("div");
  marks.className = "diff-minimap-marks";
  const viewport = document.createElement("div");
  viewport.className = "diff-minimap-viewport";
  root.append(canvas, marks, viewport);
  document.body.append(root);
  let frame = 0;
  let top = 0;
  let height = 1;
  let scaleY = 1;
  let pointer: number | null = null;
  let pressed: HTMLButtonElement | null = null;
  let originY = 0;
  let dragging = false;
  const dom = editor.view.dom;

  function track() {
    if (root.hidden) return;
    const start = Math.max(0, Math.min(height, window.scrollY - top));
    const end = Math.max(start, Math.min(height, window.scrollY + window.innerHeight - top));
    // A whole screen can be less than a pixel in a long essay. Keep its centre accurate,
    // but give the marker enough height to remain visible among dense edits.
    const markerHeight = Math.min(root.clientHeight, Math.max(18, (end - start) * scaleY));
    viewport.style.top = `${Math.max(0, Math.min(root.clientHeight - markerHeight, (start + end) * scaleY / 2 - markerHeight / 2))}px`;
    viewport.style.height = `${markerHeight}px`;
  }

  function draw() {
    frame = 0;
    if (root.hidden) return;
    const bounds = dom.getBoundingClientRect();
    top = bounds.top + window.scrollY;
    height = Math.max(1, bounds.height);
    const width = root.clientWidth;
    const mapHeight = Math.min(window.innerHeight - 152, 620, height * width / bounds.width);
    root.style.height = `${Math.max(40, mapHeight)}px`;
    scaleY = root.clientHeight / height;
    const scaleX = width / bounds.width;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(root.clientHeight * ratio);
    const ctx = canvas.getContext("2d")!;
    ctx.scale(ratio, ratio);
    ctx.fillStyle = getComputedStyle(dom).color;
    ctx.globalAlpha = 0.24;
    // Measuring every word of a long essay takes seconds, and its words are too small to read anyway: one bar per line.
    const coarse = dom.textContent!.length > COARSE_FROM;
    // Keep the real line breaks and paragraph shapes, even in lists, tables and footnotes.
    const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      if (parent.closest("[aria-hidden=true], .image-selection-overlay")) continue;
      const style = getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (coarse) {
        if (!node.textContent!.trim()) continue;
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (!rect.width || !rect.height) continue;
          ctx.fillRect((rect.left - bounds.left) * scaleX, (rect.top + rect.height * 0.3 - bounds.top) * scaleY, rect.width * scaleX, Math.max(0.5, rect.height * 0.5 * scaleY));
        }
        continue;
      }
      ctx.font = `${style.fontWeight} ${parseFloat(style.fontSize) * scaleY}px ${style.fontFamily}`;
      for (const word of node.textContent!.matchAll(/\S+/g)) {
        range.setStart(node, word.index!);
        range.setEnd(node, word.index! + word[0].length);
        const rect = range.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        // Horizontal compression is independent of vertical compression for very long essays.
        ctx.save();
        ctx.translate((rect.left - bounds.left) * scaleX, (rect.bottom - bounds.top) * scaleY);
        const measured = ctx.measureText(word[0]).width;
        if (measured) ctx.scale(rect.width * scaleX / measured, 1);
        ctx.fillText(word[0], 0, -rect.height * scaleY * 0.16);
        ctx.restore();
      }
    }
    for (const image of dom.querySelectorAll("img")) {
      const rect = image.getBoundingClientRect();
      if (image.complete && image.naturalWidth) {
        ctx.drawImage(image, (rect.left - bounds.left) * scaleX, (rect.top - bounds.top) * scaleY, rect.width * scaleX, rect.height * scaleY);
      }
    }
    ctx.globalAlpha = 1;
    marks.replaceChildren();
    const edits = dom.querySelectorAll<HTMLElement>(".agent-added, .agent-deleted, .agent-deleted-block, .agent-added-image");
    edits.forEach((edit, index) => {
      const added = edit.matches(".agent-added, .agent-added-image");
      ctx.fillStyle = added ? "rgba(48, 180, 85, 0.5)" : "rgba(226, 65, 75, 0.5)";
      for (const rect of edit.getClientRects()) {
        ctx.fillRect((rect.left - bounds.left) * scaleX, (rect.top - bounds.top) * scaleY, Math.max(4, rect.width * scaleX), Math.max(3, rect.height * scaleY));
      }
      const rect = edit.getBoundingClientRect();
      const button = document.createElement("button");
      button.type = "button";
      button.className = added ? "diff-minimap-added" : "diff-minimap-deleted";
      button.setAttribute("aria-label", `${added ? "Added" : "Removed"} ${edit.matches(".agent-added-image, .agent-deleted-image") ? "image" : "text"}, change ${index + 1}`);
      button.title = button.getAttribute("aria-label")!;
      button.style.top = `${Math.min(root.clientHeight - 6, Math.max(0, (rect.top - bounds.top) * scaleY))}px`;
      button.style.height = `${Math.max(6, Math.min(root.clientHeight, rect.height * scaleY))}px`;
      button.addEventListener("click", () => {
        const y = edit.getBoundingClientRect().top + window.scrollY;
        window.scrollTo({ top: y - window.innerHeight / 3, behavior: "instant" });
        navigated(y);
      });
      marks.append(button);
    });
    track();
  }

  const schedule = () => { if (!root.hidden && !frame) frame = requestAnimationFrame(draw); };
  const resize = new ResizeObserver(schedule);
  resize.observe(dom);
  const mutations = new MutationObserver(schedule);
  mutations.observe(dom, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "src", "style"] });
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", track, { passive: true });
  dom.addEventListener("load", schedule, true);
  const seek = (event: PointerEvent) => {
    const y = top + Math.max(0, Math.min(root.clientHeight, event.clientY - root.getBoundingClientRect().top)) / scaleY;
    window.scrollTo({ top: y - window.innerHeight / 2, behavior: "instant" });
    navigated(y);
  };
  root.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    event.preventDefault();
    pointer = event.pointerId;
    pressed = (event.target as HTMLElement).closest("button");
    originY = event.clientY;
    dragging = false;
    root.setPointerCapture(pointer);
    if (!pressed) seek(event);
  });
  root.addEventListener("pointermove", event => {
    if (event.pointerId !== pointer) return;
    dragging ||= Math.abs(event.clientY - originY) > 3;
    if (dragging) seek(event);
  });
  root.addEventListener("lostpointercapture", () => { pointer = null; });
  root.addEventListener("pointerup", event => {
    if (event.pointerId !== pointer) return;
    if (pressed && !dragging) pressed.click();
    root.releasePointerCapture(pointer);
  });
  // Pointer clicks are handled above so dragging can start even on a full-width change.
  // Programmatic clicks (above) and keyboard activation retain the buttons' normal behavior.
  root.addEventListener("click", event => {
    if (event.detail > 0) { event.preventDefault(); event.stopPropagation(); }
  }, true);

  return {
    setOpen(open: boolean) {
      if (root.hidden === !open) return;
      root.hidden = !open;
      document.body.classList.toggle("has-diff-minimap", open);
      if (open) schedule();
      else { marks.replaceChildren(); canvas.width = 0; }
    },
    destroy() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      scheme.removeEventListener("change", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", track);
      dom.removeEventListener("load", schedule, true);
      document.body.classList.remove("has-diff-minimap");
      root.remove();
    },
  };
}
