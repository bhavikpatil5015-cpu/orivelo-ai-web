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

  async scheduled(controller, env, ctx) {
    const secret = String(env?.AUTOMATION_DISPATCH_SECRET ?? "").trim();
    if (secret.length < 16) {
      console.warn(
        JSON.stringify({
          event: "automation_cron_skipped",
          reason: "missing_dispatch_secret",
          cron: controller?.cron ?? "unknown",
          scheduledTime: controller?.scheduledTime ?? Date.now(),
        }),
      );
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
        async (res) => {
          if (!res.ok) {
            console.error(
              JSON.stringify({
                event: "automation_cron_error",
                status: res.status,
                cron: controller?.cron ?? "unknown",
              }),
            );
          } else {
            const body = await res.json().catch(() => null);
            if (body && (body.materialized > 0 || body.processed > 0 || body.skipped)) {
              console.log(
                JSON.stringify({
                  event: "automation_cron_tick",
                  cron: controller?.cron ?? "unknown",
                  materialized: body.materialized ?? 0,
                  processed: body.processed ?? 0,
                  skipped: Boolean(body.skipped),
                  reason: body.reason ?? null,
                }),
              );
            }
          }
        },
        (err) => {
          console.error(
            JSON.stringify({
              event: "automation_cron_exception",
              cron: controller?.cron ?? "unknown",
              message: err instanceof Error ? err.message : "unknown_error",
            }),
          );
        },
      ),
    );
  },
};

export default worker;
