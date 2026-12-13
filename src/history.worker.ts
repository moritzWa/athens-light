import { compute, type ComputeJob } from "./history-compute";
const scope = globalThis as unknown as { onmessage: (e: MessageEvent<{ id: number; job: ComputeJob }>) => void; postMessage: (data: unknown) => void };
scope.onmessage = ({ data: { id, job } }) => {
  try { scope.postMessage({ id, result: compute(job) }); }
  catch (error) { scope.postMessage({ id, error: String(error) }); }
};
