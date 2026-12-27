import { identity } from "@/server/auth";
import { route } from "@/server/security";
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
  const freeOnly = isFreeOnlyMode();
  const [recentUsage, exactCount, account, workersAiBound] = await Promise.all([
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

  const accountQuota = workersAiBound
    ? await checkAccountWideWorkersAiQuota(Date.now(), freeOnly)
    : null;
  const isolateQuota = workersAiQuota.snapshot({ freeOnly });
  const resetsAt = nextUtcMidnightIso();

  return {
    calls: totalCalls,
    recentCalls: rows.length,
    reportedTokens,
    account,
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
