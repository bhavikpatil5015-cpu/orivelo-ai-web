import { database, checked } from "./database";
import { Problem } from "./security";
export interface AccountQuotaStatus {
  dailyUsed: number;
  dailyLimit: number;
  dailyResetsAt: string | null;
  minuteUsed: number;
  minuteLimit: number;
  minuteResetsAt: string | null;
  concurrentUsed: number;
  concurrentLimit: number;
  uploadDailyUsed: number;
  uploadDailyLimit: number;
}

export async function getQuotaStatus(id: string): Promise<AccountQuotaStatus | null> {
  try {
    const res = await database().rpc("forge_quota_status", { u: id });
    if (res.error || !res.data || typeof res.data !== "object") return null;
    const d = res.data as Partial<AccountQuotaStatus>;
    if (typeof d.dailyUsed !== "number" || typeof d.dailyLimit !== "number") return null;
    return {
      dailyUsed: d.dailyUsed,
      dailyLimit: d.dailyLimit,
      dailyResetsAt: typeof d.dailyResetsAt === "string" ? d.dailyResetsAt : null,
      minuteUsed: typeof d.minuteUsed === "number" ? d.minuteUsed : 0,
      minuteLimit: typeof d.minuteLimit === "number" ? d.minuteLimit : 30,
      minuteResetsAt: typeof d.minuteResetsAt === "string" ? d.minuteResetsAt : null,
      concurrentUsed: typeof d.concurrentUsed === "number" ? d.concurrentUsed : 0,
      concurrentLimit: typeof d.concurrentLimit === "number" ? d.concurrentLimit : 2,
      uploadDailyUsed: typeof d.uploadDailyUsed === "number" ? d.uploadDailyUsed : 0,
      uploadDailyLimit: typeof d.uploadDailyLimit === "number" ? d.uploadDailyLimit : 30,
    };
  } catch {
    return null;
  }
}

function formatResetEta(iso: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  if (diffSec < 120) return ` Resets in ${diffSec}s.`;
  const mins = Math.ceil(diffSec / 60);
  if (mins < 120) return ` Resets in ${mins}m.`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return ` Resets in ${hrs}h${remMins > 0 ? ` ${remMins}m` : ""} (${new Date(ts).toISOString().slice(11, 16)} UTC).`;
}

export async function reserve(id: string, request: string, kind: string) {
  const status = checked(
    await database().rpc("forge_reserve", {
      u: id,
      request_id: request,
      operation: kind,
    }),
  );
  if (status === "duplicate")
    throw new Problem(409, "This request already ran.");
  if (status !== "ok") {
    const quota = await getQuotaStatus(id);
    if (status === "busy") {
      const detail = quota
        ? ` (${quota.concurrentUsed}/${quota.concurrentLimit} active)`
        : "";
      throw new Problem(429, `Too many active requests${detail}. Wait for the current turn to finish.`);
    }
    if (quota) {
      if (kind === "upload" && quota.uploadDailyUsed >= quota.uploadDailyLimit) {
        throw new Problem(
          429,
          `Daily upload limit reached (${quota.uploadDailyUsed}/${quota.uploadDailyLimit}).${formatResetEta(quota.dailyResetsAt)}`,
        );
      }
      if (quota.minuteUsed >= quota.minuteLimit) {
        throw new Problem(
          429,
          `Request burst limit reached (${quota.minuteUsed}/${quota.minuteLimit} per minute).${formatResetEta(quota.minuteResetsAt)}`,
        );
      }
      if (quota.dailyUsed >= quota.dailyLimit) {
        throw new Problem(
          429,
          `Daily request limit reached (${quota.dailyUsed}/${quota.dailyLimit} in the last 24h).${formatResetEta(quota.dailyResetsAt)}`,
        );
      }
    }
    throw new Problem(429, "Usage limit reached. Try again later.");
  }
}
export async function finish(id: string, request: string, status: string) {
  checked(
    await database()
      .from("agent_tasks")
      .update({ status, finished_at: new Date().toISOString() })
      .eq("user_id", id)
      .eq("id", request),
  );
}

const SEARCH_HOURLY_PER_USER = 20;
const SEARCH_DAILY_GLOBAL = 35;
const SEARCH_MONTHLY_GLOBAL = 900;

export async function checkSearchQuota(userId: string) {
  const db = database();
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  ).toISOString();

  const [userHour, globalDay, globalMonth] = await Promise.all([
    db
      .from("agent_execution_events")
      .select("task_id", { count: "exact", head: true })
      .eq("label", "tavily_search")
      .eq("user_id", userId)
      .gte("created_at", hourAgo),
    db
      .from("agent_execution_events")
      .select("task_id", { count: "exact", head: true })
      .eq("label", "tavily_search")
      .gte("created_at", dayAgo),
    db
      .from("agent_execution_events")
      .select("task_id", { count: "exact", head: true })
      .eq("label", "tavily_search")
      .gte("created_at", monthStart),
  ]);

  if (userHour.error || globalDay.error || globalMonth.error) {
    console.warn("[orivelo:research] quota_check_unavailable");
    return;
  }
  if ((userHour.count ?? 0) >= SEARCH_HOURLY_PER_USER) {
    throw new Problem(
      429,
      "Hourly web search limit reached. Please wait before searching again.",
    );
  }
  if ((globalDay.count ?? 0) >= SEARCH_DAILY_GLOBAL) {
    throw new Problem(
      429,
      "Daily free-tier web search quota reached. Please try again tomorrow.",
    );
  }
  if ((globalMonth.count ?? 0) >= SEARCH_MONTHLY_GLOBAL) {
    throw new Problem(
      429,
      "Monthly free-tier web search quota reached.",
    );
  }
}

export async function recordSearchUsage(userId: string, requestId: string) {
  const { error } = await database()
    .from("agent_execution_events")
    .upsert(
      {
        user_id: userId,
        task_id: requestId,
        step: 0,
        label: "tavily_search",
        result: "ok",
      },
      { onConflict: "user_id,task_id,step", ignoreDuplicates: true },
    );
  if (error) {
    console.warn("[orivelo:research] quota_record_failed");
  }
}
