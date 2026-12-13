// Bun's test bundler does not understand Vite's ?worker&inline imports. The fixture serves the real
// worker bundle separately; production uses Vite's Blob worker so it works with Tauri's asset scheme.
import type { BunPlugin } from "bun";
export const workerBundlePlugin: BunPlugin = {
  name: "fixture-worker-import",
  setup(build) {
    build.onResolve({ filter: /\.worker\.ts\?worker&inline$/ }, () => ({ path: "history-worker", namespace: "fixture-worker" }));
    build.onLoad({ filter: /.*/, namespace: "fixture-worker" }, () => ({ contents: 'export default function HistoryThread() { return new Worker(new URL("/history.worker.js", location.origin), { type: "module" }); }', loader: "js" }));
  },
};
