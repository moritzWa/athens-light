import { workerBundlePlugin } from "./worker-bundle-plugin";
import { chromium, webkit, type Page } from "playwright";
import { stat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function openContextToolbar(page: Page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (await page.getByRole("toolbar", { name: "Formatting and insert" }).isVisible()) return;
  await page.evaluate(() => {
    const editor = (document.querySelector(".ProseMirror") as any).editor;
    const node = editor.view.domAtPos(editor.state.selection.to).node;
    (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement).scrollIntoView({ block: "center" });
  });
  const point = await page.evaluate(() => {
    const editor = (document.querySelector(".ProseMirror") as any).editor;
    const rect = editor.view.coordsAtPos(editor.state.selection.to);
    return { x: rect.left + 2, y: (rect.top + rect.bottom) / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right" });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.getByRole("toolbar", { name: "Formatting and insert" }).waitFor();
}

// Swaps the document the way another program would. The window may hold edits the new file lacks,
// and then the app asks what to do instead of replacing it: these tests mean to replace it.
export async function swapDocument(page: Page, content: string) {
  await page.evaluate(content => { (window as any).__fixture.disk = content; window.dispatchEvent(new Event("focus")); }, content);
  const bar = page.locator("#external-conflict");
  if (await bar.waitFor({ timeout: 1200 }).then(() => true, () => false)) await bar.getByRole("button", { name: "Take theirs" }).click();
}

// With `file`, the document is a real file inside assetDirectory, so tests can change it the way other apps do.
// With `historyDirectory`, the edit history is read from a copy of a real history folder (index.json and the
// saved texts) instead of localStorage, which is too small for long essays. Writes stay in memory.
export async function browserFixture(source: string, assetDirectory?: string, file?: string, historyDirectory?: string) {
  const historyWrites = new Map<string, string>();
  const workerBundle = await Bun.build({ entrypoints: [new URL("../src/history.worker.ts", import.meta.url).pathname], target: "browser", format: "iife" });
  if (!workerBundle.success) throw new Error("History worker bundle failed: " + workerBundle.logs);
  const workerJS = workerBundle.outputs.find(o => o.path.endsWith(".js"))!;
  const bundle = await Bun.build({ entrypoints: [new URL("../src/main.ts", import.meta.url).pathname], target: "browser", format: "iife", plugins: [workerBundlePlugin] });
  if (!bundle.success) throw new Error("Frontend bundle failed");
  const prodAssets = process.env.PRODUCTION_FRONTEND ? [...new Bun.Glob("*").scanSync(new URL("../dist/assets", import.meta.url).pathname)] : [];
  const js = prodAssets.length ? Bun.file(new URL("../dist/assets/" + prodAssets.find(p => p.endsWith(".js") && p.startsWith("index-")), import.meta.url)) : bundle.outputs.find(output => output.path.endsWith(".js"))!;
  const css = prodAssets.length ? Bun.file(new URL("../dist/assets/" + prodAssets.find(p => p.endsWith(".css")), import.meta.url)) : bundle.outputs.find(output => output.path.endsWith(".css"))!;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (assetDirectory && path === "/image-versions") {
        const paths = JSON.parse(url.searchParams.get("paths")!);
        return Response.json(await Promise.all(paths.map(async (path: string) => {
          assertAssetPath(path);
          try { const info = await stat(path, { bigint: true }); return `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}`; }
          catch { return null; }
        })));
      }
      if (historyDirectory && path === "/fixture-history") {
        const key = url.searchParams.get("kind") === "index" ? "index.json" : url.searchParams.get("hash") + ".md";
        if (!/^[0-9a-f]{64}\.md$|^index\.json$/.test(key)) throw new Error("Unexpected history key");
        if (request.method === "POST") { historyWrites.set(key, await request.text()); return new Response("ok"); }
        const written = historyWrites.get(key);
        if (written !== undefined) return new Response(written);
        try { return new Response(await readFile(join(historyDirectory, key), "utf8")); } catch { return new Response("", { status: 404 }); }
      }
      if (file && path === "/fixture-file") {
        if (url.searchParams.get("path") !== file) throw new Error("Unexpected fixture document path");
        if (request.method === "POST") { await writeFile(file, await request.text()); return new Response("ok"); }
        try { return new Response(await readFile(file, "utf8")); } catch { return new Response("Document missing", { status: 404 }); }
      }
      if (assetDirectory && path === "/fixture-image") {
        const file = url.searchParams.get("path")!;
        assertAssetPath(file);
        const asset = Bun.file(file);
        if (!await asset.exists()) return new Response("Image missing", { status: 404 });
        return new Response(asset, { headers: { "cache-control": "public, max-age=3600" } });
      }
      if (path === "/history.worker.js") return new Response(workerJS, { headers: { "content-type": "text/javascript" } });
      if (path === "/app.js") return new Response(js, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      if (path === "/app.css") return new Response(css, { headers: { "content-type": "text/css; charset=utf-8" } });
      if (path === "/fixture-image") return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100" fill="#e8e8ed"/><text x="20" y="56" font-size="18">Image fixture</text></svg>', { headers: { "content-type": "image/svg+xml" } });
      return new Response("<!doctype html><html><head><meta charset='utf-8'><link rel='stylesheet' href='/app.css'></head><body><div id='editor'></div><script src='/app.js'></script></body></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  function assertAssetPath(path: string) {
    if (!path.startsWith(`${assetDirectory}/`) || path.includes("/../")) throw new Error("Unexpected fixture asset path");
  }
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 820, height: 920 }, colorScheme: "light" });
    const errors: string[] = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    await page.addInitScript(({ source, assetDirectory, file, realHistory }) => {
      const state = { disk: source, writes: [] as string[], opens: [] as string[], copies: [] as string[], imageCopies: [] as string[], imageChecks: [] as string[][], fileChecks: 0, historyBlobReads: 0, sideFiles: [] as { path: string; content: string }[], failImageCopy: false, git: { repo: false, head: null as string | null, suggestion: null as string | null, commitError: "", commits: [] as string[], info: 0 }, speech: [] as { text: string; language: string }[], speechError: "", titleRequests: [] as string[], exports: [] as any[], titleReply: null as string | null };
      // Silent audio with one mark per word, so reading runs without making any sound.
      const silentSpeech = (text: string) => {
        const marks: { start: number; end: number; start_time: number }[] = [];
        let codePoint = 0, word = 0, from = -1;
        for (const char of [...text, " "]) {
          if (/\s/.test(char)) { if (from >= 0) marks.push({ start: from, end: codePoint, start_time: word++ * 120 }); from = -1; }
          else if (from < 0) from = codePoint;
          codePoint++;
        }
        const rate = 8000, samples = Math.max(1, Math.round(rate * 0.12 * word));
        const bytes = new Uint8Array(44 + samples * 2), view = new DataView(bytes.buffer);
        const tag = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
        tag(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); tag(8, "WAVEfmt "); view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, samples * 2, true);
        let binary = "";
        bytes.forEach(byte => { binary += String.fromCharCode(byte); });
        return { audio: btoa(binary), marks };
      };
      (window as any).__fixture = state;
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { state.copies.push(text); } } });
      (window as any).__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: "fixture" } }, transformCallback: () => 1,
        convertFileSrc: (path: string) => `/fixture-image?path=${encodeURIComponent(path)}`,
        invoke: async (command: string, args: any) => {
          if (command === "initial_path") return file ?? (assetDirectory ? `${assetDirectory}/note.md` : "/comment-fixture.md");
          if (command === "image_versions") {
            state.imageChecks.push(args.paths);
            return assetDirectory
              ? fetch(`/image-versions?paths=${encodeURIComponent(JSON.stringify(args.paths))}`).then(response => response.json())
              : args.paths.map(() => "fixture-version");
          }
          if (command === "file_version") {
            state.fileChecks++;
            return assetDirectory
              ? fetch(`/image-versions?paths=${encodeURIComponent(JSON.stringify([args.path]))}`).then(response => response.json()).then(versions => versions[0])
              : "fixture-version";
          }
          if (command === "read_file") {
            if (!file) return state.disk;
            const response = await fetch(`/fixture-file?path=${encodeURIComponent(args.path)}`);
            if (!response.ok) throw new Error(await response.text());
            return response.text();
          }
          if (command === "write_file" && file && args.path !== file) state.sideFiles.push({ path: args.path, content: args.content });
          else if (command === "write_file") {
            state.disk = args.content; state.writes.push(args.content);
            if (file) await fetch(`/fixture-file?path=${encodeURIComponent(args.path)}`, { method: "POST", body: args.content });
          }
          if (command === "open_url") state.opens.push(args.url);
          if (command === "git_status") return { repo: state.git.repo, dirty: state.git.repo && state.disk !== state.git.head };
          if (command === "git_commit_info") { state.git.info++; return { head: state.git.head, diff: "diff", recent: ["Earlier commit"] }; }
          if (command === "git_commit_message") return state.git.suggestion;
          if (command === "git_commit") {
            if (state.git.commitError) throw state.git.commitError;
            state.git.commits.push(args.message);
            state.git.head = state.disk;
          }
          if (command === "file_modified") return Date.now();
          // The edit history lives in localStorage, so it survives a page reload the way the app data folder survives a restart.
          if (command === "history_read_blob") state.historyBlobReads++;
          if (realHistory) {
            const url = (kind: string, hash = "") => "/fixture-history?kind=" + kind + "&hash=" + hash;
            if (command === "history_read_index") return fetch(url("index")).then(r => r.ok ? r.text() : null);
            if (command === "history_read_blob") return fetch(url("blob", args.hash)).then(r => r.ok ? r.text() : null);
            if (command === "history_write_index") { await fetch(url("index"), { method: "POST", body: args.json }); return null; }
            if (command === "history_write_blob") { await fetch(url("blob", args.hash), { method: "POST", body: args.text }); return null; }
            if (command === "history_prune") return null;
          }
          if (command === "history_read_index") return localStorage.getItem("history-index:" + args.path);
          if (command === "history_write_index") { localStorage.setItem("history-index:" + args.path, args.json); return null; }
          if (command === "history_read_blob") return localStorage.getItem("history-blob:" + args.path + ":" + args.hash);
          if (command === "history_write_blob") { localStorage.setItem("history-blob:" + args.path + ":" + args.hash, args.text); return null; }
          if (command === "history_names") {
            const names = JSON.parse(localStorage.getItem("history-names:" + args.path) ?? "{}");
            return Object.fromEntries(args.entries.filter((e: any) => names[e.id]).map((e: any) => [e.id, names[e.id]]));
          }
          if (command === "history_prune") {
            const prefix = "history-blob:" + args.path + ":";
            for (const key of Object.keys(localStorage)) if (key.startsWith(prefix) && !args.keep.includes(key.slice(prefix.length))) localStorage.removeItem(key);
            return null;
          }
          if (command === "history_export") { state.exports.push(args); return "/exported"; }
          if (command === "history_edit_title") { state.titleRequests.push(args.diff); return state.titleReply; }
          if (command === "font_size") return 12;
          if (command === "speech_synthesize") {
            state.speech.push({ text: args.text, language: args.language });
            if (state.speechError) throw state.speechError;
            return silentSpeech(args.text);
          }
           if (command === "pick_image") return "assets/my photo.png";
           if (command === "copy_image_to_clipboard") {
             if (state.failImageCopy) throw new Error("Image unavailable");
             state.imageCopies.push(args.source);
           }
          return 1;
        },
      };
    }, { source, assetDirectory, file, realHistory: !!historyDirectory });
    await page.goto(server.url.href);
    await page.locator(".ProseMirror").waitFor();
    return { page, errors, close: async () => { await browser?.close(); server.stop(true); } };
  } catch (error) { await browser?.close(); server.stop(true); throw error; }
}
