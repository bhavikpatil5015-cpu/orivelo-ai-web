import { BUILD_META } from "@/lib/build-meta.generated";
import { getBloodRuntimeStatus } from "@/lib/blood/runtime";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { requireAdmin } from "@/server/admin/rbac";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { providerCapabilities } from "@/server/providers";
import { getSearchProviderStatus } from "@/server/research";
import { Problem, route } from "@/server/security";
import {
  checkAccountWideWorkersAiQuota,
  isWorkersAiAvailable,
  workersAiQuota,
} from "@/server/workers-ai";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireAdmin(req, "overview:read");
  const db = database();
  const dbStart = Date.now();

  const [
    overviewRes,
    usersRes,
    workersAiBound,
    accountQuota,
    recentIncidentsRes,
    recentSecurityRes,
  ] = await Promise.all([
    db.rpc("admin_overview_metrics"),
    db.auth.admin.listUsers({ page: 1, perPage: 100 }),
    isWorkersAiAvailable(),
    checkAccountWideWorkersAiQuota(Date.now(), true).catch(() => null),
    db
      .from("admin_incidents")
      .select("id,title,severity,category,status,occurrences,last_seen_at,app_version")
      .order("last_seen_at", { ascending: false })
      .limit(6),
    db
      .from("admin_security_events")
      .select("id,event_type,severity,source_ip,path,detail,created_at")
      .order("created_at", { ascending: false })
      .limit(6),
  ]);

  const dbLatencyMs = Date.now() - dbStart;
  const migrationPending = Boolean(
    overviewRes.error && isMissingRelationError(overviewRes.error),
  );

  // Fallback gracefully to existing forge_stats if additive admin migration is pending.
  let metrics: Record<string, unknown> | null = null;
  if (!overviewRes.error && overviewRes.data && typeof overviewRes.data === "object") {
    metrics = overviewRes.data as Record<string, unknown>;
  } else if (migrationPending) {
    const legacy = await db.rpc("forge_stats");
    if (!legacy.error && legacy.data && typeof legacy.data === "object") {
      const l = legacy.data as Record<string, unknown>;
      metrics = {
        profilesTotal: 0,
        active24h: Number(l.active24h ?? 0),
        active7d: null,
        requests: {
          day: null,
          week: null,
          month: Number(l.calls ?? 0),
          done: null,
          failed: Number(l.failures ?? 0),
          cancelled: null,
          running: null,
        },
        tokens: {
          inputTotal: null,
          outputTotal: null,
          total: Number(l.reportedTokens ?? 0),
          last24h: null,
        },
        spendInr: {
          dayConfirmed: 0,
          weekConfirmed: 0,
          monthConfirmed: 0,
          reserved: 0,
          monthEstimated: 0,
        },
        incidents: { open: 0, critical: 0 },
        securityAlerts24h: 0,
        integrations: { mcpTotal: 0, mcpUnhealthy: 0, pluginsTotal: 0 },
        budgetConfig: null,
        platformSettings: null,
        limits: l.limits ?? null,
        dailySeries: [],
      };
    }
  } else if (overviewRes.error) {
    throw new Problem(503, "Unable to aggregate overview metrics.");
  }

  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  let newUsers24h = 0;
  let newUsers7d = 0;
  const authTotal = usersRes.error ? null : usersRes.data.total;
  if (!usersRes.error && Array.isArray(usersRes.data.users)) {
    for (const u of usersRes.data.users) {
      const created = Date.parse(u.created_at ?? "");
      if (!Number.isFinite(created)) continue;
      if (created >= dayAgo) newUsers24h += 1;
      if (created >= weekAgo) newUsers7d += 1;
    }
  }

  const providers = providerCapabilities({ workersAiConfigured: workersAiBound });
  const isolateQuota = workersAiQuota.snapshot({ freeOnly: true });
  const runtime = getBloodRuntimeStatus();

  return {
    generatedAt: new Date().toISOString(),
    migrationPending,
    version: {
      version: BUILD_META.version,
      commit: BUILD_META.commit,
      shortCommit: BUILD_META.shortCommit,
      branch: BUILD_META.branch,
      environment: BUILD_META.environment,
      builtAt: BUILD_META.builtAt,
    },
    users: {
      total: authTotal,
      active24h: (metrics?.active24h as number | null) ?? 0,
      active7d: (metrics?.active7d as number | null) ?? null,
      new24h: usersRes.error ? null : newUsers24h,
      new7d: usersRes.error ? null : newUsers7d,
    },
    metrics,
    health: {
      database: {
        status: overviewRes.error && !migrationPending ? "degraded" : "connected",
        latencyMs: dbLatencyMs,
        migrationPending,
      },
      ai: {
        configured: workersAiBound,
        defaultModel: DEFAULT_WORKERS_AI_MODEL,
        freeOnly: true,
        exhausted: isolateQuota.exhausted,
        quotaVerified: accountQuota?.verified ?? false,
        usedNeurons: accountQuota?.verified
          ? accountQuota.usedNeurons
          : isolateQuota.usedNeurons,
        maxDailyNeurons:
          accountQuota?.maxDailyNeurons ?? isolateQuota.maxDailyNeurons,
        remainingNeurons: accountQuota?.verified
          ? accountQuota.remainingNeurons
          : isolateQuota.remainingNeurons,
        requestCount: accountQuota?.verified
          ? accountQuota.requestCount
          : isolateQuota.requestCount,
        maxDailyRequests:
          accountQuota?.maxDailyRequests ?? isolateQuota.maxDailyRequests,
        resetsAt: accountQuota?.resetsAt ?? null,
        source: accountQuota?.source ?? "isolate-guard",
      },
      providers,
      search: getSearchProviderStatus(),
      browserResearch: process.env.ORIVELO_BROWSER_FREE === "1",
      runtime: {
        engine: runtime.engine,
        enabled: runtime.enabled,
        circuitOpen: runtime.circuitOpen,
        calls: runtime.calls,
        fallbacks: runtime.fallbacks,
      },
    },
    recentIncidents: !recentIncidentsRes.error && Array.isArray(recentIncidentsRes.data)
      ? recentIncidentsRes.data
      : [],
    recentSecurityAlerts: !recentSecurityRes.error && Array.isArray(recentSecurityRes.data)
      ? recentSecurityRes.data
      : [],
  };
});
