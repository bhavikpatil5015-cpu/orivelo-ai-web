import { database, checked } from "./database";
import { logDiagnosticEvent } from "./diagnostics";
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
  iterationsDailyUsed?: number;
  iterationsDailyLimit?: number;
  iterationsDailyResetsAt?: string | null;
  iterationsMinuteUsed?: number;
  iterationsMinuteLimit?: number;
  iterationsMinuteResetsAt?: string | null;
  completed24h?: number;
  failed24h?: number;
  cancelled24h?: number;
  staleRunning?: number;
  providerCalls24h?: number;
  reportedTokens24h?: number;
  limitScope?: "per-user" | "global-default";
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
      ...(typeof d.iterationsDailyUsed === "number" ? { iterationsDailyUsed: d.iterationsDailyUsed } : {}),
      ...(typeof d.iterationsDailyLimit === "number" ? { iterationsDailyLimit: d.iterationsDailyLimit } : {}),
      ...(d.iterationsDailyResetsAt !== undefined ? { iterationsDailyResetsAt: typeof d.iterationsDailyResetsAt === "string" ? d.iterationsDailyResetsAt : null } : {}),
      ...(typeof d.iterationsMinuteUsed === "number" ? { iterationsMinuteUsed: d.iterationsMinuteUsed } : {}),
      ...(typeof d.iterationsMinuteLimit === "number" ? { iterationsMinuteLimit: d.iterationsMinuteLimit } : {}),
      ...(d.iterationsMinuteResetsAt !== undefined ? { iterationsMinuteResetsAt: typeof d.iterationsMinuteResetsAt === "string" ? d.iterationsMinuteResetsAt : null } : {}),
      ...(typeof d.completed24h === "number" ? { completed24h: d.completed24h } : {}),
      ...(typeof d.failed24h === "number" ? { failed24h: d.failed24h } : {}),
      ...(typeof d.cancelled24h === "number" ? { cancelled24h: d.cancelled24h } : {}),
      ...(typeof d.staleRunning === "number" ? { staleRunning: d.staleRunning } : {}),
      ...(typeof d.providerCalls24h === "number" ? { providerCalls24h: d.providerCalls24h } : {}),
      ...(typeof d.reportedTokens24h === "number" ? { reportedTokens24h: d.reportedTokens24h } : {}),
      ...(d.limitScope === "per-user" || d.limitScope === "global-default" ? { limitScope: d.limitScope } : {}),
    };
  } catch {
    return null;
  }
}

function secondsUntilIso(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return undefined;
  return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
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

function isMissingRpcError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    /function.*does not exist|could not find the function/i.test(error.message ?? "")
  );
}

export async function reserve(
  id: string,
  request: string,
  kind: string,
  options?: { parentTaskId?: string },
) {
  const db = database();
  let rpcRes: { data: unknown; error: { code?: string; message?: string } | null };
  if (kind === "agent_turn" || options?.parentTaskId) {
    rpcRes = await db.rpc("forge_reserve_v2", {
      u: id,
      request_id: request,
      operation: kind,
      parent_id: options?.parentTaskId ?? null,
    });
    if (rpcRes.error && isMissingRpcError(rpcRes.error)) {
      // Backward compatibility when hosted Supabase has not applied Phase 2.7.1 migration yet.
      rpcRes = await db.rpc("forge_reserve", {
        u: id,
        request_id: request,
        operation: kind === "agent_turn" ? "agent" : kind,
      });
    }
  } else {
    rpcRes = await db.rpc("forge_reserve", {
      u: id,
      request_id: request,
      operation: kind,
    });
  }
  const status = checked(rpcRes);
  if (status === "duplicate")
    throw new Problem(409, "This request already ran.", { code: "duplicate_request" });
  if (status !== "ok") {
    const quota = await getQuotaStatus(id);
    if (status === "busy") {
      const detail = quota
        ? ` (${quota.concurrentUsed}/${quota.concurrentLimit} active)`
        : "";
      throw new Problem(
        429,
        `Too many active requests${detail}. Wait for the current turn to finish.`,
        { code: "internal_limit", scope: "concurrency", retryAfterSeconds: 5 },
      );
    }
    if (quota) {
      if (kind === "upload" && quota.uploadDailyUsed >= quota.uploadDailyLimit) {
        throw new Problem(
          429,
          `Daily upload limit reached (${quota.uploadDailyUsed}/${quota.uploadDailyLimit}).${formatResetEta(quota.dailyResetsAt)}`,
          {
            code: "internal_limit",
            scope: "internal_limit",
            resetsAt: quota.dailyResetsAt ?? undefined,
            retryAfterSeconds: secondsUntilIso(quota.dailyResetsAt),
          },
        );
      }
      if (
        kind === "agent_turn" &&
        typeof quota.iterationsMinuteUsed === "number" &&
        typeof quota.iterationsMinuteLimit === "number" &&
        quota.iterationsMinuteUsed >= quota.iterationsMinuteLimit
      ) {
        throw new Problem(
          429,
          `Agent iteration burst limit reached (${quota.iterationsMinuteUsed}/${quota.iterationsMinuteLimit} per minute).${formatResetEta(quota.iterationsMinuteResetsAt ?? null)}`,
          {
            code: "internal_limit",
            scope: "burst",
            resetsAt: quota.iterationsMinuteResetsAt ?? undefined,
            retryAfterSeconds: secondsUntilIso(quota.iterationsMinuteResetsAt),
          },
        );
      }
      if (
        kind === "agent_turn" &&
        typeof quota.iterationsDailyUsed === "number" &&
        typeof quota.iterationsDailyLimit === "number" &&
        quota.iterationsDailyUsed >= quota.iterationsDailyLimit
      ) {
        throw new Problem(
          429,
          `Daily Agent iteration limit reached (${quota.iterationsDailyUsed}/${quota.iterationsDailyLimit} in the last 24h).${formatResetEta(quota.iterationsDailyResetsAt ?? null)}`,
          {
            code: "internal_limit",
            scope: "internal_limit",
            resetsAt: quota.iterationsDailyResetsAt ?? undefined,
            retryAfterSeconds: secondsUntilIso(quota.iterationsDailyResetsAt),
          },
        );
      }
      if (quota.minuteUsed >= quota.minuteLimit) {
        throw new Problem(
          429,
          `Request burst limit reached (${quota.minuteUsed}/${quota.minuteLimit} per minute).${formatResetEta(quota.minuteResetsAt)}`,
          {
            code: "internal_limit",
            scope: "burst",
            resetsAt: quota.minuteResetsAt ?? undefined,
            retryAfterSeconds: secondsUntilIso(quota.minuteResetsAt),
          },
        );
      }
      if (quota.dailyUsed >= quota.dailyLimit) {
        throw new Problem(
          429,
          `Daily request limit reached (${quota.dailyUsed}/${quota.dailyLimit} in the last 24h).${formatResetEta(quota.dailyResetsAt)}`,
          {
            code: "internal_limit",
            scope: "internal_limit",
            resetsAt: quota.dailyResetsAt ?? undefined,
            retryAfterSeconds: secondsUntilIso(quota.dailyResetsAt),
          },
        );
      }
    }
    throw new Problem(429, "Internal usage limit reached. Try again later.", {
      code: "internal_limit",
      scope: "internal_limit",
      retryAfterSeconds: 60,
    });
  }
}

export async function heartbeatTask(id: string, request: string): Promise<void> {
  try {
    await database().rpc("forge_heartbeat", { u: id, request_id: request });
  } catch {
    // Best-effort heartbeat keeps long-running tasks from being reaped prematurely.
  }
}

export async function finish(id: string, request: string, status: string) {
  const now = new Date().toISOString();
  const db = database();
  const res = await db
    .from("agent_tasks")
    .update({ status, finished_at: now, updated_at: now })
    .eq("user_id", id)
    .eq("id", request);
  if (
    res.error &&
    /\bupdated_at\b/i.test(res.error.message ?? "") &&
    (res.error.code === "PGRST204" || res.error.code === "42703")
  ) {
    checked(
      await db
        .from("agent_tasks")
        .update({ status, finished_at: now })
        .eq("user_id", id)
        .eq("id", request),
    );
    return;
  }
  checked(res);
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
    const firstErr = userHour.error ?? globalDay.error ?? globalMonth.error;
    logDiagnosticEvent("warn", {
      scope: "research",
      event: "quota_check_unavailable",
      errorCode: firstErr?.code ?? null,
      errorCategory: firstErr?.message ?? "db_error",
    });
    throw new Problem(
      503,
      "Search quota verification is temporarily unavailable. Please retry.",
      { code: "search_quota_unavailable", retryAfterSeconds: 30 },
    );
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
  // Use sentinel step -1 so web-search quota markers never collide with
  // Agent execution step 0 under primary key (user_id, task_id, step).
  const { error } = await database()
    .from("agent_execution_events")
    .upsert(
      {
        user_id: userId,
        task_id: requestId,
        step: -1,
        label: "tavily_search",
        result: "ok",
      },
      { onConflict: "user_id,task_id,step", ignoreDuplicates: true },
    );
  if (error) {
    logDiagnosticEvent("warn", {
      scope: "research",
      event: "quota_record_failed",
      requestId,
      errorCode: error.code ?? null,
      errorCategory: error.message ?? "db_error",
    });
  }
}
