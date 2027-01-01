import { writeAuditLog } from "@/server/admin/audit";
import { getBudgetConfig, mapBudgetConfig } from "@/server/admin/budget";
import { requireAdmin } from "@/server/admin/rbac";
import { captureSecurityEvent } from "@/server/admin/telemetry";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const updateLimitsSchema = z.strictObject({
  inrExchangeRate: z.number().min(1).max(500),
  dailyLimitInr: z.number().min(0).max(1_000_000),
  weeklyLimitInr: z.number().min(0).max(5_000_000),
  monthlyLimitInr: z.number().min(0).max(20_000_000),
  alertThresholdPct: z.int().min(10).max(100),
});

const billingActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("set_kill_switch"),
    enabled: z.boolean(),
    reason: z.string().trim().min(5).max(400),
    confirm: z.literal("KILL_SWITCH"),
  }),
  z.strictObject({
    action: z.literal("set_paid_inference"),
    enabled: z.boolean(),
    reason: z.string().trim().min(8).max(400),
    confirm: z.enum(["ENABLE_PAID", "DISABLE_PAID"]),
  }),
]);

export const GET = route(async (req) => {
  await requireAdmin(req, "billing:read");
  const url = new URL(req.url);
  const days = Math.max(1, Math.min(365, Number(url.searchParams.get("days") || "30") || 30));
  const db = database();

  const [config, breakdownRes, overviewRes, ledgerRes] = await Promise.all([
    getBudgetConfig(),
    db.rpc("admin_usage_breakdown", { p_days: days }),
    db.rpc("admin_overview_metrics"),
    db
      .from("admin_spend_ledger")
      .select("id,user_id,request_id,provider_id,model_id,state,amount_inr,input_tokens,output_tokens,source,note,created_at")
      .order("created_at", { ascending: false })
      .limit(50),
  ]);

  const migrationPending = Boolean(
    breakdownRes.error && isMissingRelationError(breakdownRes.error),
  );
  const overview =
    !overviewRes.error && overviewRes.data && typeof overviewRes.data === "object"
      ? (overviewRes.data as { spendInr?: Record<string, number> })
      : null;

  const spendInr = overview?.spendInr ?? {
    dayConfirmed: 0,
    weekConfirmed: 0,
    monthConfirmed: 0,
    reserved: 0,
    monthEstimated: 0,
  };

  // Compute real budget alert flags from configured limits & actual INR spend.
  const alerts: Array<{ level: "warn" | "critical"; message: string }> = [];
  if (config.emergencyKillSwitch) {
    alerts.push({
      level: "critical",
      message: "Emergency paid-inference kill switch is ACTIVE. All paid inference is blocked.",
    });
  }
  const threshold = config.alertThresholdPct / 100;
  if (config.dailyLimitInr > 0 && spendInr.dayConfirmed >= config.dailyLimitInr * threshold) {
    alerts.push({
      level: spendInr.dayConfirmed >= config.dailyLimitInr ? "critical" : "warn",
      message: `Daily INR spend reached ${Math.round((spendInr.dayConfirmed / config.dailyLimitInr) * 100)}% of limit.`,
    });
  }
  if (config.monthlyLimitInr > 0 && spendInr.monthConfirmed >= config.monthlyLimitInr * threshold) {
    alerts.push({
      level: spendInr.monthConfirmed >= config.monthlyLimitInr ? "critical" : "warn",
      message: `Monthly INR spend reached ${Math.round((spendInr.monthConfirmed / config.monthlyLimitInr) * 100)}% of limit.`,
    });
  }

  return {
    migrationPending,
    config,
    spendInr,
    alerts,
    breakdown:
      !breakdownRes.error && breakdownRes.data
        ? breakdownRes.data
        : { windowDays: days, byProvider: [], byModel: [], byUser: [], ledger: {} },
    recentLedger: !ledgerRes.error && Array.isArray(ledgerRes.data) ? ledgerRes.data : [],
    note:
      "Paid inference stays disabled until explicitly authorized by a Super Admin. Orivelo never automatically recharges balances or activates paid tiers.",
  };
});

export const PUT = route(async (req) => {
  const ctx = await requireAdmin(req, "billing:write");
  const payload = await body(req, updateLimitsSchema, 2048);
  const db = database();

  const { data, error } = await db
    .from("admin_budget_config")
    .update({
      inr_exchange_rate: payload.inrExchangeRate,
      daily_limit_inr: payload.dailyLimitInr,
      weekly_limit_inr: payload.weeklyLimitInr,
      monthly_limit_inr: payload.monthlyLimitInr,
      alert_threshold_pct: payload.alertThresholdPct,
      updated_by: ctx.userId,
      updated_at: new Date().toISOString(),
    })
    .eq("singleton", true)
    .select("*")
    .maybeSingle();
  if (error || !data) throw new Problem(503, "Unable to update INR spending limits.");

  await writeAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "billing.limits_updated",
    targetType: "budget_config",
    targetId: "singleton",
    severity: "warn",
    metadata: payload,
    requestId: ctx.requestId,
  });

  return { ok: true, config: mapBudgetConfig(data as Record<string, unknown>) };
});

export const POST = route(async (req) => {
  const payload = await body(req, billingActionSchema, 2048);
  const perm =
    payload.action === "set_paid_inference" ? "paid_inference:manage" : "kill_switch:toggle";
  const ctx = await requireAdmin(req, perm);
  const db = database();

  if (payload.action === "set_kill_switch") {
    const { data, error } = await db
      .from("admin_budget_config")
      .update({
        emergency_kill_switch: payload.enabled,
        ...(payload.enabled ? { paid_inference_enabled: false } : {}),
        updated_by: ctx.userId,
        updated_at: new Date().toISOString(),
      })
      .eq("singleton", true)
      .select("*")
      .maybeSingle();
    if (error || !data) throw new Problem(503, "Unable to update emergency kill switch.");

    await writeAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: payload.enabled ? "billing.kill_switch_activated" : "billing.kill_switch_cleared",
      targetType: "budget_config",
      targetId: "singleton",
      severity: "critical",
      reason: payload.reason,
      requestId: ctx.requestId,
    });
    void captureSecurityEvent({
      eventType: "kill_switch_changed",
      severity: "critical",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Emergency paid-inference kill switch set to ${payload.enabled ? "ACTIVE" : "OFF"}.`,
    });
    return { ok: true, config: mapBudgetConfig(data as Record<string, unknown>) };
  }

  if (payload.action === "set_paid_inference") {
    if (payload.enabled && payload.confirm !== "ENABLE_PAID") {
      throw new Problem(400, "Explicit ENABLE_PAID confirmation is required.");
    }
    if (!payload.enabled && payload.confirm !== "DISABLE_PAID") {
      throw new Problem(400, "Explicit DISABLE_PAID confirmation is required.");
    }
    const current = await getBudgetConfig();
    if (payload.enabled && current.emergencyKillSwitch) {
      throw new Problem(409, "Clear the emergency kill switch before enabling paid inference.");
    }
    if (payload.enabled && current.monthlyLimitInr <= 0) {
      throw new Problem(
        409,
        "Set a non-zero monthly INR spending limit before enabling paid inference.",
      );
    }
    const { data, error } = await db
      .from("admin_budget_config")
      .update({
        paid_inference_enabled: payload.enabled,
        updated_by: ctx.userId,
        updated_at: new Date().toISOString(),
      })
      .eq("singleton", true)
      .select("*")
      .maybeSingle();
    if (error || !data) throw new Problem(503, "Unable to update paid inference authorization.");

    await writeAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: payload.enabled ? "billing.paid_enabled" : "billing.paid_disabled",
      targetType: "budget_config",
      targetId: "singleton",
      severity: "critical",
      reason: payload.reason,
      requestId: ctx.requestId,
    });
    return { ok: true, config: mapBudgetConfig(data as Record<string, unknown>) };
  }

  throw new Problem(400, "Unsupported billing action.");
});
