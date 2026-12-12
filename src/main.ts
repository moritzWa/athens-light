import { Editor } from "@tiptap/core";
import { extensions } from "./extensions";
import { splitFrontMatter, unsupportedSyntax } from "./frontmatter";
import { merge3 } from "./merge";
import { loadMarkdown, keepPlace } from "./document";
import { showConflict, type ConflictChoice } from "./external-conflict";
import { normalizeMarkdown as normalize } from "./comments";
import { mountComments } from "./comment-ui";
import { mountLinks } from "./link-ui";
import { mountToolbar } from "./toolbar";
import { mountCommit, type CommitInfo } from "./commit-ui";
import { mountAgentDiff } from "./agent-diff-ui";
import { createHistory } from "./history";
import { mountAgentSkill } from "./agent-skill-ui";
import { mountTableControls } from "./table-ui";
import { mountImageReload, setImageDocumentPath } from "./images";
import { createPathCopiedToast, createNotice } from "./toast";
import { createReader, type Speech } from "./speech";
import { mountSpeechControls } from "./speech-controls";
import { mountFind } from "./find-ui";
import { mountToc } from "./toc-ui";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { applyFontSize } from "./font-size";
import logo from "./athens-logo.svg";
import "./style.css";

const SAVE_DELAY_MS = 400;
const WATCH_INTERVAL_MS = 1000;

type RecentFile = { path: string; name: string; dir: string };

async function renderLauncher() {
  document.body.classList.add("launcher");
  const recent = await invoke<RecentFile[]>("recent_files");
  document.getElementById("editor")!.innerHTML = `
    <img class="logo" src="${logo}" alt="" />
    <button id="new">New Markdown File…</button>
    <button id="open">Open File…</button>
    ${recent.length ? `<div class="recent-title">Recent</div><ul class="recent"></ul>` : ""}
  `;
  document.getElementById("new")!.onclick = () => invoke("new_file");
  document.getElementById("open")!.onclick = () => invoke("open_file");
  const list = document.querySelector<HTMLUListElement>("ul.recent");
  for (const file of recent) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "recent-name";
    name.textContent = file.name;
    const dir = document.createElement("span");
    dir.className = "recent-dir";
    dir.textContent = file.dir;
    item.title = file.path;
    item.append(name, dir);
    item.onclick = () => invoke("open_recent", { path: file.path });
    list?.append(item);
  }
  await mountAgentSkill(document.getElementById("editor")!, {
    status: () => invoke("agent_skill_status"),
    install: () => invoke("agent_skill_install"),
    uninstall: () => invoke("agent_skill_uninstall"),
    skip: () => invoke("agent_skill_skip"),
  });
}

async function followFontSize() {
  applyFontSize(await invoke<number>("font_size"));
  await getCurrentWindow().listen<number>("font-size", event => applyFontSize(event.payload));
}

const baseName = (p: string) => p.split("/").pop()!;

// Where "Keep both" puts the version that was in the window, e.g. "note (my edits 2026-11-18 14.30.05).md".
function copyPath(path: string) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  return path.replace(/(\.[^./]*)?$/, ` (my edits ${stamp})$1`);
}

async function main() {
  await followFontSize();
  const initial = await invoke<string | null>("initial_path");
  if (!initial) return renderLauncher();
  let path: string = initial;
  document.title = baseName(path);
  const showPathCopied = createPathCopiedToast(document);
  const notify = createNotice(document);
  await getCurrentWindow().listen("path-copied", showPathCopied);

  let lastDisk = await invoke<string>("read_file", { path });
  const history = createHistory({
    readIndex: () => invoke("history_read_index", { path }),
    writeIndex: json => invoke("history_write_index", { path, json }),
    readBlob: hash => invoke("history_read_blob", { path, hash }),
    writeBlob: (hash, text) => invoke("history_write_blob", { path, hash, text }),
    prune: (keep, ids) => invoke("history_prune", { path, keep, ids }),
    names: entries => invoke("history_names", { path, entries }),
    created: () => invoke("file_created", { path }),
  });
  try {
    const modified = await invoke<number | null>("file_modified", { path });
    await history.opened(lastDisk, typeof modified === "number" ? modified : Date.now());
  } catch (error) {
    console.warn("Could not read the edit history", error);
  }
  let { front, body } = splitFrontMatter(lastDisk);
  let timer: number | undefined;

  const editor = new Editor({
    element: document.getElementById("editor")!,
    extensions,
    autofocus: "start",
    onUpdate: () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(save, SAVE_DELAY_MS);
    },
  });
  setImageDocumentPath(editor, path);
  const stopImageReload = mountImageReload(editor);
  editor.on("destroy", stopImageReload);

  // What the editor produces for the untouched file. Saves only happen when
  // the content differs from this, so merely opening a file never rewrites it.
  const serialize = () => front + normalize(editor.getMarkdown());
  let synced: string;
  // The editor's text for the last version that came from outside the app (opening the file, or an outside write).
  // Edits the user made since then are what an outside write must not erase.
  let base: string;

  let commitUi: ReturnType<typeof mountCommit> | undefined;
  let saves = 0;
  let knownVersion: string | null | undefined;
  let conflict: { theirs: string; base: string; close: () => void } | undefined;

  let writing = false;

  async function write() {
    const md = serialize();
    writing = true;
    try {
      await invoke("write_file", { path, content: md });
    } finally {
      writing = false;
    }
    synced = md;
    lastDisk = md;
    saves++;
    history.saved(md);
    void commitUi?.refresh();
  }

  async function save() {
    window.clearTimeout(timer);
    timer = undefined;
    if (!editor.isEditable || conflict) return;
    if (serialize() === synced) return;
    // Never write over an external change we have not looked at yet.
    try { if (await checkDisk(false)) return; } catch { /* unreadable file: save as before */ }
    await write();
  }

  const header = document.createElement("div");
  header.id = "titlebar";
  header.setAttribute("data-tauri-drag-region", "");
  const title = document.createElement("span");
  title.id = "title";
  title.textContent = baseName(path);
  header.append(title);
  document.body.prepend(header);

  let unsupportedSyntaxName: string | null = null;
  function load() {
    const unsupported = loadMarkdown(editor, body);
    unsupportedSyntaxName = unsupported;
    header.querySelector("#badge")?.remove();
    if (unsupported) {
      const badge = document.createElement("span");
      badge.id = "badge";
      badge.textContent = `Read-only: this file has ${unsupported}, which Athens Light can't save`;
      header.append(badge);
    }
  }
  load();
  synced = serialize();
  base = synced;
  commitUi = mountCommit(header, {
    backend: {
      status: () => invoke("git_status", { path }),
      info: () => invoke<CommitInfo>("git_commit_info", { path }),
      suggest: (diff, recent) => invoke<string | null>("git_commit_message", { diff, recent }),
      commit: message => invoke("git_commit", { path, message }),
    },
    flush: async () => {
      await save();
      if (conflict) throw new Error("The file changed outside Athens Light. Resolve that first.");
      return lastDisk;
    },
    fileName: () => baseName(path),
    restoreFocus: () => editor.view.focus(),
  });
  editor.on("destroy", () => commitUi?.destroy());
  void commitUi.refresh();
  const agentDiff = mountAgentDiff(header, {
    editor,
    history,
    flush: async () => {
      await save();
      if (conflict) throw new Error("The file changed outside Athens Light. Resolve that first.");
    },
    canEdit: () => !unsupportedSyntaxName,
    describe: diff => invoke<string | null>("history_edit_title", { diff }),
    exportVersions: versions => invoke("history_export", { name: baseName(path).replace(/\.[^.]+$/, "") + " history", fileName: baseName(path), versions }),
  });
  editor.on("destroy", () => { agentDiff.destroy(); history.destroy(); });
  const comments = mountComments(editor);
  editor.on("destroy", () => comments.destroy());
  const links = mountLinks(editor, url => invoke("open_url", { url }));
  editor.on("destroy", () => links.destroy());
  const tableControls = mountTableControls(editor);
  editor.on("destroy", () => tableControls.destroy());
  const toolbar = mountToolbar(editor, { comment: comments.add, canComment: comments.canAdd, pickImage: () => invoke<string | null>("pick_image", { path }) });
  editor.on("destroy", () => toolbar.destroy());
  const reader = createReader(editor, { synthesize: (text, language) => invoke<Speech>("speech_synthesize", { text, language }) });
  const find = mountFind(editor);
  editor.on("destroy", () => find.destroy());
  const toc = mountToc(editor);
  editor.on("destroy", () => toc.destroy());
  const speechControls = mountSpeechControls(reader);
  editor.on("destroy", () => { speechControls.destroy(); reader.destroy(); });

  title.addEventListener("click", () => {
    const input = document.createElement("input");
    input.id = "title-input";
    input.value = baseName(path);
    input.spellcheck = false;
    title.replaceWith(input);
    input.focus();
    input.setSelectionRange(0, input.value.replace(/\.[^.]*$/, "").length);

    let done = false;
    const finish = async (commit: boolean) => {
      if (done) return;
      done = true;
      let failed = false;
      if (commit && input.value.trim() !== baseName(path)) {
        try {
          await save();
          if (conflict) throw new Error("Unresolved external change");
          path = await invoke<string>("rename_file", { path, newName: input.value });
          knownVersion = undefined;
          setImageDocumentPath(editor, path);
          void commitUi?.refresh();
        } catch {
          failed = true;
        }
      }
      title.textContent = baseName(path);
      document.title = baseName(path);
      input.replaceWith(title);
      if (failed) {
        title.classList.add("error");
        setTimeout(() => title.classList.remove("error"), 1200);
      }
      editor.commands.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  });

  // `before` is what the file held before the outside write, when lastDisk no longer says.
  function accept(disk: string, before = lastDisk, record = true) {
    window.clearTimeout(timer);
    timer = undefined;
    lastDisk = disk;
    ({ front, body } = splitFrontMatter(disk));
    const restore = keepPlace(editor);
    load();
    synced = serialize();
    base = synced;
    restore();
    void commitUi?.refresh();
    if (agentDiff.isOpen()) editor.setEditable(false, false);
    if (record) void agentDiff.record(before, disk);
  }

  // A failing history must never stop the user's text from being kept or an outside change from being handled.
  const keepVersion = (text: string) => history.keep(text).catch(error => console.warn("Could not keep your version in the edit history", error));

  function raiseConflict(theirs: string, before: string) {
    conflict = { theirs, base: before, close: showConflict(document, choice => void resolve(choice)) };
  }

  // Outside programs often write from a copy that is older than the window, so an outside write is merged with
  // what the window holds instead of replacing it. Nothing the user typed is dropped: what does not clash is
  // merged and saved, and where both changed the same words the user's text stays and the choice bar appears.
  async function mergeExternal(disk: string) {
    const before = lastDisk;
    let mine = serialize();
    await keepVersion(mine);
    const latest = serialize();
    if (latest !== mine) {
      mine = latest;
      void keepVersion(mine);
    }
    const restore = keepPlace(editor);
    const show = (text: string) => {
      window.clearTimeout(timer);
      timer = undefined;
      ({ front, body } = splitFrontMatter(text));
      load();
    };
    show(disk);
    const theirs = serialize();
    const merged = merge3(base, mine, theirs);
    if (unsupportedSyntaxName || unsupportedSyntax(merged.text)) {
      // The merge cannot be shown here: keep the window as it was and let the user choose.
      show(mine);
      restore();
      lastDisk = disk;
      raiseConflict(disk, before);
      void agentDiff.record(before, disk, true);
      return;
    }
    show(merged.text);
    restore();
    if (agentDiff.isOpen()) editor.setEditable(false, false);
    lastDisk = disk;
    base = theirs;
    void agentDiff.record(before, disk, true);
    if (merged.conflicts) {
      synced = theirs;
      raiseConflict(disk, before);
    } else if (merged.text === theirs) {
      synced = serialize();
      notify("Outside changes were already in your version");
    } else {
      await write();
      notify("Outside changes were merged with your edits");
    }
  }

  // True when the file changed outside the app and was reloaded or raised a conflict.
  async function inspectDisk(force: boolean): Promise<boolean> {
    const current = path;
    const version = await invoke<string | null>("file_version", { path });
    if (!force && (version === null || version === knownVersion)) return false;
    const before = saves;
    if (writing) return false;
    const disk = await invoke<string>("read_file", { path });
    // Our own save may be what changed the file; look again on the next check.
    if (writing || saves !== before || path !== current) return false;
    knownVersion = version;
    if (disk === lastDisk) return false;
    if (conflict) {
      void agentDiff.record(lastDisk, disk, true);
      conflict.theirs = disk;
      lastDisk = disk;
    } else if (!unsupportedSyntaxName && serialize() !== base) {
      await mergeExternal(disk);
    } else {
      accept(disk);
    }
    return true;
  }

  let checks: Promise<unknown> = Promise.resolve();
  function checkDisk(force: boolean): Promise<boolean> {
    const run = checks.then(() => inspectDisk(force));
    checks = run.catch(() => {});
    return run;
  }

  async function resolve(choice: ConflictChoice) {
    const current = conflict;
    if (!current) return;
    try {
      if (choice === "mine") {
        await write();
      } else {
        await keepVersion(serialize());
        if (choice === "both") await invoke("write_file", { path: copyPath(path), content: serialize() });
        accept(current.theirs, current.base, false);
      }
    } catch (error) {
      console.warn("Could not resolve the external change", error);
      return;
    }
    conflict = undefined;
    current.close();
  }

  // Other apps, git and agents change the open file at any time, so watch it
  // instead of waiting for focus. Stat-polling survives every way of replacing it.
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try { await checkDisk(false); } catch (error) { console.warn("Could not check the open file", error); }
    polling = false;
  };
  const watcher = window.setInterval(poll, WATCH_INTERVAL_MS);
  const refocus = () => {
    void commitUi?.refresh();
    void checkDisk(true).catch(() => {});
  };
  window.addEventListener("focus", refocus);
  editor.on("destroy", () => {
    window.clearInterval(watcher);
    window.removeEventListener("focus", refocus);
    conflict?.close();
  });

  // Saving is automatic, so Cmd+S reads aloud; it still flushes a pending save.
  window.addEventListener("keydown", (e) => {
    if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key === "s") {
      e.preventDefault();
      save();
      if (!e.repeat) reader.toggle();
    } else if (agentDiff.handleKey(e) || reader.handleKey(e)) {
      e.preventDefault();
    }
  });

  await getCurrentWindow().onCloseRequested(async (e) => {
    if (conflict) return e.preventDefault();
    if (timer === undefined) {
      await history.flush().catch(() => {});
      return;
    }
    e.preventDefault();
    await save();
    await history.flush().catch(() => {});
    if (!conflict) await getCurrentWindow().destroy();
  });
}

main();
