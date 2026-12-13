// Inline as a Blob: WebKit cannot load worker scripts through Tauri's custom asset protocol.
import HistoryThread from "./history.worker.ts?worker&inline";
import { invoke } from "@tauri-apps/api/core";
import type { ComputeJob } from "./history-compute";
import type { DocDiff } from "./agent-diff";
export type ComputedSummary = { added: number; deleted: number; fallback: string; prompt: string };
/** A dedicated worker: background summaries never queue ahead of a user-selected comparison. */
export function historyWorker() {
  let worker: Worker | undefined;
  let next = 0;
  let disposed = false;
  const pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>();
  const fail = (error: Error) => { for (const p of pending.values()) p.reject(error); pending.clear(); worker?.terminate(); worker = undefined; };
  function run<T>(job: ComputeJob): Promise<T> {
    if (disposed) return Promise.reject(new Error("History worker stopped"));
    try { worker ??= new HistoryThread(); }
    catch (error) {
      void invoke("history_diagnostic", { message: String(error) }).catch(() => {});
      return Promise.reject(error);
    }
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) {
        void invoke("history_diagnostic", { message: data.error }).catch(() => {});
        p?.reject(new Error(data.error));
      } else p?.resolve(data.result);
    };
    worker.onerror = event => {
      event.preventDefault();
      const message = event.message || "History worker failed";
      void invoke("history_diagnostic", { message }).catch(() => {});
      fail(new Error(message));
    };
    const id = ++next;
    return new Promise<T>((resolve, reject) => { pending.set(id, { resolve, reject }); worker!.postMessage({ id, job }); });
  }
  return {
    compare: (before: string, from: string, current: any) => run<DocDiff>({ kind: "compare", before, from, current }),
    summary: (before: string, after: string, from: string, to: string) => run<ComputedSummary>({ kind: "summary", before, after, from, to }),
    destroy: () => { disposed = true; fail(new Error("History worker stopped")); },
  };
}
