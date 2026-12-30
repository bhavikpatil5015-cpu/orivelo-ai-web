/**
 * Orivelo AI — Cloudflare Worker wrapper around OpenNext.
 *
 * Loads the core WASM runtime binding while forwarding all HTTP traffic
 * directly to the OpenNext fetch handler.
 */

import openNextWorker from "../.open-next/worker.js";
import bloodCoreWasm from "../src/lib/blood/orivelo-core.wasm";

function syncBloodRuntimeBinding(env) {
  const raw = String(env?.ORIVELO_BLOOD_WASM ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
    globalThis.__ORIVELO_BLOOD_WASM_MODULE__ = null;
    globalThis.__ORIVELO_BLOOD_WASM_DISABLED__ = true;
  } else {
    globalThis.__ORIVELO_BLOOD_WASM_DISABLED__ = false;
    globalThis.__ORIVELO_BLOOD_WASM_MODULE__ = bloodCoreWasm;
  }
}

syncBloodRuntimeBinding(null);

const worker = {
  async fetch(request, env, ctx) {
    syncBloodRuntimeBinding(env);
    return openNextWorker.fetch(request, env, ctx);
  },
};

export default worker;
