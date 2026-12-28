// Worker entry. The runtime allows only handlers and Durable Object classes as
// exports here, so the logic lives in app.ts.
import { createWorker } from "./app";

export { GpuBudget } from "@reflex-cloudflare/edge-router";
export default createWorker();
