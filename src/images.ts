import Image from "@tiptap/extension-image";
import type { Editor } from "@tiptap/core";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { NodeSelection } from "@tiptap/pm/state";
import "./images.css";

const paths = new WeakMap<Editor, string>();
const reloads = new WeakMap<Editor, { versions: Map<string, string | null>; listeners: Set<() => void> }>();

// One bounded batch per document, not one timer per image. No document
// transactions are needed, so refreshes cannot save Markdown or enter undo.
export function mountImageReload(editor: Editor) {
  const state = { versions: new Map<string, string | null>(), listeners: new Set<() => void>() };
  reloads.set(editor, state);
  let stopped = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout>;
  const refresh = async () => {
    if (stopped || busy) return;
    busy = true;
    const documentPath = paths.get(editor);
    try {
      const localPaths = new Set<string>();
      editor.state.doc.descendants(node => {
        if (node.type.name !== "image" || !documentPath) return;
        try {
          const local = localImagePath(String(node.attrs.src ?? ""), documentPath);
          if (local) localPaths.add(local);
        } catch { /* A malformed URL must not stop other images refreshing. */ }
      });
      const sources = [...localPaths];
      if (sources.length) {
        const versions = await invoke<(string | null)[]>("image_versions", { paths: sources });
        if (stopped || paths.get(editor) !== documentPath) return;
        sources.forEach((source, index) => state.versions.set(source, versions[index]));
        for (const listener of state.listeners) listener();
      }
      for (const source of state.versions.keys()) if (!localPaths.has(source)) state.versions.delete(source);
    } catch (error) {
      console.warn("Could not check external images", error);
    } finally {
      busy = false;
      if (!stopped) timer = setTimeout(refresh, 1000);
    }
  };
  const focus = () => { clearTimeout(timer); void refresh(); };
  window.addEventListener("focus", focus);
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener("focus", focus);
    state.listeners.clear();
    reloads.delete(editor);
  };
}
export async function copySelectedImage(editor: Editor) {
  const selection = editor.state.selection;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== "image") throw new Error("Select an image first");
  const source = String(selection.node.attrs.src ?? "");
  const path = paths.get(editor);
  const local = path ? localImagePath(source, path) ?? source : source;
  if (/\.svg(?:[?#]|$)/i.test(source)) {
    const view = editor.view.nodeDOM(selection.from) as HTMLElement | null;
    const image = view?.querySelector("img");
    if (!image || !image.complete || !image.naturalWidth) throw new Error("Image not ready");
    const scale = Math.min(2, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    let png: string;
    try { png = canvas.toDataURL("image/png"); }
    catch {
      // Asset protocol images can be drawn but their canvas cannot be read.
      // Load the same version as a same-origin blob for WebKit to rasterize.
      const response = await fetch(image.currentSrc);
      if (!response.ok) throw new Error("Image unavailable");
      const url = URL.createObjectURL(await response.blob());
      try {
        const copy = new window.Image();
        copy.src = url;
        await copy.decode();
        canvas.width = canvas.width;
        context.drawImage(copy, 0, 0, canvas.width, canvas.height);
        png = canvas.toDataURL("image/png");
      } finally { URL.revokeObjectURL(url); }
    }
    await invoke("copy_image_to_clipboard", { source: png });
  } else await invoke("copy_image_to_clipboard", { source: local });
}
export function editSelectedImageCaption(editor: Editor) {
  const selection = editor.state.selection;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== "image") return;
  (editor.view.nodeDOM(selection.from) as HTMLElement | null)?.dispatchEvent(new Event("image-caption-edit"));
}
export function setImageDocumentPath(editor: Editor, path: string) {
  paths.set(editor, path);
  editor.view.dispatch(editor.state.tr.setMeta("imageBase", true));
}

/** The address an image's source loads from in the window, or null when it cannot be resolved. */
export function imageUrl(editor: Editor, source: string): string | null {
  const path = paths.get(editor);
  try {
    const local = path ? localImagePath(source, path) : null;
    return local ? convertFileSrc(local) : source;
  } catch { return null; }
}

export function localImagePath(source: string, documentPath: string): string | null {
  if (/^(?:https?:|data:|blob:)/i.test(source)) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(source) && !source.startsWith("file:")) return null;
  const base = "file:///" + documentPath.replace(/^\//, "").split("/").map(encodeURIComponent).join("/");
  return decodeURIComponent(new URL(source, base).pathname);
}

export const DocumentImage = Image.extend({
  draggable: false,
  renderMarkdown: node => {
    const source = String(node.attrs?.src ?? "").replace(/[\s<>]/g, encodeURIComponent).replace(/\(/g, "%28").replace(/\)/g, "%29");
    const alt = String(node.attrs?.alt ?? "").replace(/[\\[\]]/g, "\\$&").replace(/\r?\n/g, " ");
    const title = String(node.attrs?.title ?? "").replace(/[\\"]/g, "\\$&").replace(/\r?\n/g, " ");
    return title ? `![${alt}](${source} "${title}")` : `![${alt}](${source})`;
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement("div");
      dom.className = "document-image";
      dom.contentEditable = "false";
      dom.draggable = false;
      const image = document.createElement("img");
      image.alt = node.attrs.alt ?? "";
      image.draggable = false;
      // Keep hit testing off the bitmap itself. In WKWebView, hitting the img
      // can activate macOS Live Text instead of selecting the document node.
      const overlay = document.createElement("span");
      overlay.className = "image-selection-overlay";
      overlay.setAttribute("aria-hidden", "true");
      const frame = document.createElement("div");
      frame.className = "image-frame";
      frame.append(image, overlay);
      dom.append(frame);
      // The title is the Markdown caption. It is plain text, edited in place.
      let caption: HTMLElement | undefined;
      const commit = () => {
        if (!caption) return;
        const text = (caption.textContent ?? "").replace(/\s+/g, " ").trim();
        const pos = getPos();
        if (text === (node.attrs.title ?? "")) {
          if (!text) { caption.remove(); caption = undefined; }
          else caption.textContent = text;
          return;
        }
        // Setting the title redraws this view, so the caption is rebuilt from the node.
        if (typeof pos === "number") editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, title: text || null }));
      };
      const showCaption = (text: string) => {
        caption = document.createElement("figcaption");
        caption.className = "image-caption";
        caption.textContent = text;
        caption.spellcheck = false;
        caption.contentEditable = "plaintext-only";
        if (caption.contentEditable !== "plaintext-only") caption.contentEditable = "true";
        caption.setAttribute("role", "textbox");
        caption.setAttribute("aria-label", "Image caption");
        caption.addEventListener("blur", commit);
        caption.addEventListener("keydown", event => {
          // The browser would select the whole document from inside this nested editable.
          if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "a" && caption) {
            event.preventDefault();
            window.getSelection()?.selectAllChildren(caption);
            return;
          }
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            if (event.key === "Escape" && caption) caption.textContent = node.attrs.title ?? "";
            caption?.blur();
            editor.view.focus();
          }
        });
        dom.append(caption);
        return caption;
      };
      if (node.attrs.title) showCaption(node.attrs.title);
      dom.addEventListener("image-caption-edit", () => {
        const field = caption ?? showCaption("");
        field.focus();
        const range = document.createRange();
        range.selectNodeContents(field);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      const select = (event: PointerEvent) => {
        if (event.button !== 0 || (event.target as Element).closest(".image-caption")) return;
        event.preventDefault();
        const pos = getPos();
        if (typeof pos !== "number") return;
        editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)));
        editor.view.focus();
      };
      dom.addEventListener("pointerdown", select);
      let previous = "";
      const update = () => {
        const pos = getPos();
        const selection = editor.state.selection;
        dom.classList.toggle("image-in-selection", typeof pos === "number" && selection.from <= pos && selection.to >= pos + node.nodeSize);
        const path = paths.get(editor);
        const source = node.attrs.src ?? "";
        try {
          const local = path ? localImagePath(source, path) : null;
          const version = local ? reloads.get(editor)?.versions.get(local) : undefined;
          const identity = JSON.stringify({ path, source, version });
          if (identity === previous) return;
          previous = identity;
          const url = local ? convertFileSrc(local) : source;
          image.src = local && version !== undefined ? `${url}${url.includes("?") ? "&" : "?"}athensAsset=${encodeURIComponent(version ?? "missing")}` : url;
        } catch { image.removeAttribute("src"); }
      };
      update();
      const listeners = reloads.get(editor)?.listeners;
      listeners?.add(update);
      editor.on("transaction", update);
      return {
        dom,
        ignoreMutation: mutation => mutation.type !== "selection",
        stopEvent: event => !!(event.target as Element | null)?.closest?.(".image-caption") || ["pointerdown", "mousedown", "click", "dblclick", "dragstart"].includes(event.type),
        destroy: () => { listeners?.delete(update); editor.off("transaction", update); dom.removeEventListener("pointerdown", select); },
      };
    };
  },
});
