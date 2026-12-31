import { NextResponse } from "next/server";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { discoverModels } from "@/server/model-registry";
import { isFreeOnlyMode, providerCapabilities } from "@/server/providers";
import { velonaModels } from "@/server/velona-provider";
import { isWorkersAiAvailable, workersAiQuota } from "@/server/workers-ai";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const workersAiConfigured = await isWorkersAiAvailable();
  const providers = providerCapabilities({ workersAiConfigured });
  const active = providers.find((p) => p.configured);
  const freeOnly = isFreeOnlyMode();
  const discovery = await discoverModels(freeOnly, req.signal);
  const paidModels = await velonaModels(req.signal).catch(() => []);
  const quotaSnapshot = workersAiQuota.snapshot({ freeOnly });

  // Return minimal public model availability without exposing internal
  // account-wide neuron consumption details to unauthenticated callers.
  return NextResponse.json(
    {
      activeProvider: active?.id ?? "none",
      freeOnly,
      source: discovery.source,
      fetchedAt: discovery.fetchedAt,
      defaultModel: active ? DEFAULT_WORKERS_AI_MODEL : null,
      models: [...discovery.models, ...paidModels],
      velonaAvailable: paidModels.length > 0,
      workersAi: {
        configured: workersAiConfigured,
        model: DEFAULT_WORKERS_AI_MODEL,
        exhausted: quotaSnapshot.exhausted,
      },
      providers: providers.map(({ id, label, configured, contextLimit }) => ({
        id,
        label,
        configured,
        contextLimit,
      })),
    },
    {
      headers: {
        "Cache-Control": "public, max-age=15, stale-while-revalidate=30",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
