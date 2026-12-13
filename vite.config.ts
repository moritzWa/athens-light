import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  worker: {
    plugins: () => [{
      name: "history-worker-no-styles",
      enforce: "pre" as const,
      // Schema extensions share view modules with the editor. Their CSS must not be injected into
      // a worker: Vite's inline worker CSS injector calls document.createElement at startup.
      resolveId(source: string) { if (/\.css(?:\?|$)/.test(source)) return "\0history-worker-style"; },
      load(id: string) { if (id === "\0history-worker-style") return "export default {}"; },
    }],
  },
  server: { port: 1420, strictPort: true },
  build: { target: "safari15", outDir: "dist" },
});
