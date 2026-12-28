/**
 * Orivelo AI — Cloudflare Worker Cron Wrapper around OpenNext
 *
 * Preserves the exact OpenNext fetch handler while adding a free-tier
 * Cloudflare Cron Trigger (`scheduled`) that dispatches due automations
 * in-process (respects `global_fetch_strictly_public` with zero self-egress).
 */

import openNextWorker from "../.open-next/worker.js";

const worker = {
  async fetch(request, env, ctx) {
    return openNextWorker.fetch(request, env, ctx);
  },

  async scheduled(_controller, env, ctx) {
    const secret = String(env?.AUTOMATION_DISPATCH_SECRET ?? "").trim();
    if (secret.length < 16) {
      return;
    }
    const req = new Request("https://orivelo-internal.local/api/automations/dispatch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    ctx.waitUntil(
      openNextWorker.fetch(req, env, ctx).then(
        () => undefined,
        () => undefined,
      ),
    );
  },
};

export default worker;
