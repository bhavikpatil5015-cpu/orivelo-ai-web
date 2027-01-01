import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { getClientIp, route } from "@/server/security";
import { getQuotaStatus } from "@/server/usage";
import { isFreeOnlyMode } from "@/server/providers";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import {
  checkAccountWideWorkersAiQuota,
  isWorkersAiAvailable,
  nextUtcMidnightIso,
  workersAiQuota,
} from "@/server/workers-ai";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const { id, client } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const freeOnly = isFreeOnlyMode();
  const [recentUsage, exactCount, account, workersAiBound, accountQuota] =
    await Promise.all([
      client
        .from("usage_records")
        .select("input_tokens,output_tokens")
        .eq("user_id", id)
        .order("created_at", { ascending: false })
        .limit(200),
      client
        .from("usage_records")
        .select("task_id", { count: "exact", head: true })
        .eq("user_id", id),
      getQuotaStatus(id).catch(() => null),
      isWorkersAiAvailable(),
      checkAccountWideWorkersAiQuota(Date.now(), freeOnly).catch(() => null),
    ]);

  const rows = !recentUsage.error && Array.isArray(recentUsage.data)
    ? recentUsage.data
    : [];
  const reportedTokens = rows.reduce(
    (sum, r) =>
      sum +
      (typeof r.input_tokens === "number" ? r.input_tokens : 0) +
      (typeof r.output_tokens === "number" ? r.output_tokens : 0),
    0,
  );
  const totalCalls =
    !exactCount.error && typeof exactCount.count === "number"
      ? exactCount.count
      : rows.length;

  const isolateQuota = workersAiQuota.snapshot({ freeOnly });
  const resetsAt = nextUtcMidnightIso();

  return {
    calls: totalCalls,
    recentCalls: rows.length,
    reportedTokens,
    account,
    breakdown: {
      requests: account
        ? {
            used24h: account.dailyUsed,
            limit24h: account.dailyLimit,
            resetsAt: account.dailyResetsAt,
            minuteUsed: account.minuteUsed,
            minuteLimit: account.minuteLimit,
            concurrentUsed: account.concurrentUsed,
            concurrentLimit: account.concurrentLimit,
            limitScope: account.limitScope ?? "global-default",
          }
        : null,
      iterations:
        account && typeof account.iterationsDailyUsed === "number"
          ? {
              used24h: account.iterationsDailyUsed,
              limit24h: account.iterationsDailyLimit ?? null,
              resetsAt: account.iterationsDailyResetsAt ?? null,
              minuteUsed: account.iterationsMinuteUsed ?? 0,
              minuteLimit: account.iterationsMinuteLimit ?? null,
            }
          : null,
      tasks:
        account && typeof account.completed24h === "number"
          ? {
              completed24h: account.completed24h,
              failed24h: account.failed24h ?? 0,
              cancelled24h: account.cancelled24h ?? 0,
              staleRunning: account.staleRunning ?? 0,
            }
          : null,
      provider: {
        callsTotal: totalCalls,
        calls24h: account?.providerCalls24h ?? null,
        reportedTokensRecent: reportedTokens,
        reportedTokens24h: account?.reportedTokens24h ?? null,
      },
    },
    workersAi: {
      configured: workersAiBound,
      model: DEFAULT_WORKERS_AI_MODEL,
      freeOnly,
      verified: accountQuota?.verified ?? false,
      usedNeurons: accountQuota?.verified
        ? accountQuota.usedNeurons
        : isolateQuota.usedNeurons,
      maxDailyNeurons: accountQuota?.maxDailyNeurons ?? isolateQuota.maxDailyNeurons,
      remainingNeurons: accountQuota?.verified
        ? accountQuota.remainingNeurons
        : isolateQuota.remainingNeurons,
      requestCount: accountQuota?.verified
        ? accountQuota.requestCount
        : isolateQuota.requestCount,
      maxDailyRequests: accountQuota?.maxDailyRequests ?? isolateQuota.maxDailyRequests,
      source: accountQuota?.source ?? "isolate-guard",
      resetsAt,
    },
    note: "Clearing chat history or local storage never resets AI provider usage quotas.",
  };
});
