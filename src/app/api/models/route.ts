import { NextResponse } from "next/server";
import { DEFAULT_KADO_MODEL, DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { discoverModels } from "@/server/model-registry";
import { isFreeOnlyMode, providerCapabilities } from "@/server/providers";
import { isWorkersAiAvailable, workersAiQuota } from "@/server/workers-ai";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const workersAiConfigured = await isWorkersAiAvailable();
  const providers = providerCapabilities({ workersAiConfigured });
  const active = providers.find((p) => p.configured);
  const freeOnly = isFreeOnlyMode();
  const discovery = await discoverModels(freeOnly, req.signal);
  return NextResponse.json(
    {
      activeProvider: active?.id ?? "none",
      freeOnly,
      source: discovery.source,
      fetchedAt: discovery.fetchedAt,
      defaultModel:
        active?.id === "cloudflare-workers-ai"
          ? DEFAULT_WORKERS_AI_MODEL
          : active?.id === "kado"
            ? DEFAULT_KADO_MODEL
            : null,
      models: discovery.models,
      workersAi: {
        configured: workersAiConfigured,
        binding: "AI",
        model: DEFAULT_WORKERS_AI_MODEL,
        quota: workersAiQuota.snapshot({ freeOnly }),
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
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      },
    },
  );
}
