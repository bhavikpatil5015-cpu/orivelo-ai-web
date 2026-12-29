import { NextResponse } from "next/server";
import { BUILD_META } from "@/lib/build-meta.generated";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { getSearchProviderStatus } from "@/server/research";
import { serverConfig } from "@/server/supabase-config";
import { isWorkersAiAvailable, workersAiQuota } from "@/server/workers-ai";

export const dynamic = "force-dynamic";

/**
 * Lightweight, privacy-safe public health endpoint.
 * Exposes zero secrets, user data, quota counts, or internal runtime/architecture identifiers.
 * Detailed runtime telemetry is restricted to the authorized `/api/admin` endpoint.
 */
export async function GET() {
  const aiConfigured = await isWorkersAiAvailable();
  const supabaseConfigured = Boolean(serverConfig());
  const webSearchConfigured = Boolean(process.env.TAVILY_API_KEY?.trim());
  const browserResearchEnabled = process.env.ORIVELO_BROWSER_FREE === "1";
  const aiExhausted = aiConfigured
    ? workersAiQuota.snapshot({ freeOnly: true }).exhausted
    : false;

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
