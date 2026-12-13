import { plugin } from "bun";
import { workerBundlePlugin } from "./worker-bundle-plugin";
plugin(workerBundlePlugin);
