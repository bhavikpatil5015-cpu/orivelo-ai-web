/**
 * Orivelo AI — Authoritative Atomic INR Budget Enforcement & Kill Switch Guards
 *
 * Single source of truth for ALL paid inference execution paths:
 * - Free inference remains available independently of paid budget caps.
 * - Paid inference stays strictly DISABLED unless explicitly enabled by a
 *   Super Admin in `admin_budget_config` AND the emergency kill switch is OFF
 *   AND a positive monthly INR limit is set.
 * - Fails CLOSED whenever budget verification or database state is unavailable.
 */

import { Problem } from "../security.ts";

export interface BudgetConfig {
  paidInferenceEnabled: boolean;
  emergencyKillSwitch: boolean;
  inrExchangeRate: number;
  dailyLimitInr: number;
  weeklyLimitInr: number;
  monthlyLimitInr: number;
  alertThresholdPct: number;
  updatedAt: string | null;
}

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  paidInferenceEnabled: false,
  emergencyKillSwitch: false,
  inrExchangeRate: 84.5,
  dailyLimitInr: 0,
  weeklyLimitInr: 0,
  monthlyLimitInr: 0,
  alertThresholdPct: 80,
  updatedAt: null,
};

export function mapBudgetConfig(row: Record<string, unknown> | null | undefined): BudgetConfig {
  if (!row) return { ...DEFAULT_BUDGET_CONFIG };
  return {
    paidInferenceEnabled: Boolean(row.paid_inference_enabled),
    emergencyKillSwitch: Boolean(row.emergency_kill_switch),
    inrExchangeRate: Number(row.inr_exchange_rate ?? 84.5),
    dailyLimitInr: Number(row.daily_limit_inr ?? 0),
    weeklyLimitInr: Number(row.weekly_limit_inr ?? 0),
    monthlyLimitInr: Number(row.monthly_limit_inr ?? 0),
    alertThresholdPct: Number(row.alert_threshold_pct ?? 80),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
  };
}

/**
 * Loads the authoritative budget configuration.
 * Pass `{ failClosed: true }` on execution paths so DB outages deny paid inference.
 */
export async function getBudgetConfig(options?: { failClosed?: boolean }): Promise<BudgetConfig> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) {
    if (options?.failClosed) {
      throw new Problem(503, "Paid inference budget verification unavailable.", {
        code: "budget_unavailable",
      });
    }
    return { ...DEFAULT_BUDGET_CONFIG };
  }
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database()
      .from("admin_budget_config")
      .select("*")
      .eq("singleton", true)
      .maybeSingle();
    if (error || !data) {
      if (options?.failClosed) {
        throw new Problem(503, "Paid inference budget configuration unavailable.", {
          code: "budget_unavailable",
        });
      }
      return { ...DEFAULT_BUDGET_CONFIG };
    }
    return mapBudgetConfig(data as Record<string, unknown>);
  } catch (err) {
    if (options?.failClosed) {
      if (err instanceof Problem) throw err;
      throw new Problem(503, "Paid inference budget configuration unavailable.", {
        code: "budget_unavailable",
      });
    }
    return { ...DEFAULT_BUDGET_CONFIG };
  }
}

export function isPaidInferencePermitted(cfg: BudgetConfig): boolean {
  return cfg.paidInferenceEnabled === true && cfg.emergencyKillSwitch === false;
}

export async function reserveBudgetInr(params: {
  idempotencyKey: string;
  userId?: string | null;
  requestId?: string | null;
  providerId: string;
  modelId: string;
  amountInr: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  source?: "provider" | "estimated" | "manual";
}): Promise<{ ok: boolean; id?: string; reason?: string; duplicate?: boolean }> {
  if (!Number.isFinite(params.amountInr) || params.amountInr <= 0) {
    return { ok: false, reason: "invalid_amount" };
  }
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database().rpc("admin_reserve_budget_inr", {
      p_idempotency_key: params.idempotencyKey,
      p_user_id: params.userId ?? null,
      p_request_id: params.requestId ?? null,
      p_provider_id: params.providerId,
      p_model_id: params.modelId,
      p_amount_inr: params.amountInr,
      p_input_tokens: params.inputTokens ?? null,
      p_output_tokens: params.outputTokens ?? null,
      p_source: params.source ?? "estimated",
    });
    if (error || !data || typeof data !== "object") {
      return { ok: false, reason: "budget_rpc_unavailable" };
    }
    const d = data as { ok?: unknown; id?: unknown; reason?: unknown; duplicate?: unknown };
    return {
      ok: d.ok === true,
      id: typeof d.id === "string" ? d.id : undefined,
      reason: typeof d.reason === "string" ? d.reason : undefined,
      duplicate: d.duplicate === true,
    };
  } catch {
    return { ok: false, reason: "budget_rpc_unavailable" };
  }
}

export async function settleBudgetInr(params: {
  ledgerId: string;
  nextState: "confirmed" | "released" | "estimated";
  actualAmountInr?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  source?: "provider" | "estimated" | "manual";
}): Promise<boolean> {
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database().rpc("admin_settle_budget_inr", {
      p_ledger_id: params.ledgerId,
      p_next_state: params.nextState,
      p_actual_amount_inr: params.actualAmountInr ?? null,
      p_input_tokens: params.inputTokens ?? null,
      p_output_tokens: params.outputTokens ?? null,
      p_source: params.source ?? "provider",
    });
    if (error || !data || typeof data !== "object") return false;
    return (data as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}
