import { test, expect } from "bun:test";
import { historyWorker } from "../src/history-worker";

test("a disposed history worker cannot be resurrected by delayed snapshot reads", async () => {
  const original = globalThis.Worker;
  let launches = 0;
  (globalThis as any).Worker = class { constructor() { launches++; } };
  try {
    const worker = historyWorker();
    worker.destroy();
    await expect(worker.compare("a", "old", { type: "doc" })).rejects.toThrow("stopped");
    await expect(worker.summary("a", "b", "old", "new")).rejects.toThrow("stopped");
    expect(launches).toBe(0);
  } finally { (globalThis as any).Worker = original; }
});
