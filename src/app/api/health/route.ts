import { NextResponse } from "next/server";
import { getBloodRuntimeStatus } from "@/lib/blood/runtime";
import { BUILD_META } from "@/lib/build-meta.generated";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { getSearchProviderStatus } from "@/server/research";
import { serverConfig } from "@/server/supabase-config";
import { isWorkersAiAvailable, workersAiQuota } from "@/server/workers-ai";

export const dynamic = "force-dynamic";

/**
 * Lightweight, privacy-safe production health endpoint.
 * Exposes zero secrets, user data, or exact quota utilization counts.
 */
export async function GET() {
  const aiConfigured = await isWorkersAiAvailable();
  const supabaseConfigured = Boolean(serverConfig());
  const webSearchConfigured = Boolean(process.env.TAVILY_API_KEY?.trim());
  const browserResearchEnabled = process.env.ORIVELO_BROWSER_FREE === "1";
  const aiExhausted = aiConfigured
    ? workersAiQuota.snapshot({ freeOnly: true }).exhausted
    : false;
  const bloodStatus = getBloodRuntimeStatus();

  const healthy = supabaseConfigured && aiConfigured && !aiExhausted;

  return NextResponse.json(
    {
      ok: healthy,
      status: healthy
        ? "healthy"
        : !supabaseConfigured
          ? "unavailable"
          : "degraded",
      version: BUILD_META.version,
      commit: BUILD_META.shortCommit,
      model: DEFAULT_WORKERS_AI_MODEL,
      checks: {
        ai: !aiConfigured
          ? "unavailable"
          : aiExhausted
            ? "quota_limited"
            : "available",
        supabase: supabaseConfigured ? "configured" : "unavailable",
        webSearch: webSearchConfigured ? "configured" : "unconfigured",
        browserResearch: browserResearchEnabled ? "enabled" : "disabled",
        bloodRuntime: !bloodStatus.enabled
          ? "disabled"
          : bloodStatus.engine === "blood-wasm"
            ? "wasm"
            : "fallback",
      },
      blood: {
        engine: bloodStatus.engine,
        abiVersion: bloodStatus.abiVersion,
        wasmBytes: bloodStatus.wasmBytes,
        calls: bloodStatus.calls,
        fallbacks: bloodStatus.fallbacks,
      },
      searchProviders: getSearchProviderStatus(),
      timestamp: new Date().toISOString(),
    },
    {
      status: supabaseConfigured ? 200 : 503,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "X-Request-Id": crypto.randomUUID(),
      },
    },
  );
}
