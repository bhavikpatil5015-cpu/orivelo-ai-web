/**
 * Orivelo AI — Single Unified Automations Orchestrator
 *
 * Consolidates lifecycle CRUD, pause/resume, enable/disable, duplicate, run-now,
 * cancel, approve/reject, retry, webhook ingestion, AI-assisted NL interpretation,
 * notifications, audit logs, emergency kill switch, and background cron dispatching.
 */

import { z } from "zod";
import {
  automationCreateSchema,
  automationUpdateSchema,
  computeNextRunAt,
  formatScheduleLabel,
  getAutomationTemplate,
  isWithinQuietHours,
  parseAutomationPrompt,
  type AutomationChatCommand,
  type AutomationCreateInput,
  type AutomationUpdateInput,
  type ParsedAutomationDraft,
  type ScheduleConfig,
} from "../../lib/automations.ts";
import { resolveTimezone } from "../../lib/system-context.ts";
import { database } from "../database.ts";
import { complete } from "../intelligence.ts";
import { logDiagnosticEvent } from "../diagnostics.ts";
import { Problem } from "../security.ts";
import {
  checkAccountWideWorkersAiQuota,
  isWorkersAiAvailable,
  meterBackgroundWorkersAiCall,
} from "../workers-ai.ts";
import { executeAutomation, type AutomationRow } from "./handlers.ts";
import {
  deriveWebhookSigningSecret,
  sha256Hex,
  validateMonitorUrl,
  verifyWebhookSignature,
} from "./security.ts";

export interface DashboardSummary {
  total: number;
  active: number;
  paused: number;
  disabled: number;
  running: number;
  awaitingApproval: number;
  completed: number;
  failed: number;
  deadLetter: number;
  unreadNotifications: number;
  killSwitch: boolean;
  globalMaxConcurrent: number;
}

function validateAutomationConfig(input: Partial<AutomationCreateInput> | AutomationUpdateInput) {
  const url = input.eventConditions?.url ?? input.targetRef?.url;
  if (url) {
    const check = validateMonitorUrl(url);
    if (!check.ok) throw new Problem(400, check.reason, { code: "ssrf_blocked" });
  }
}

function dbError(error: { message?: string; code?: string } | null, fallback: string) {
  if (!error) return;
  const msg = error.message ?? "";
  if (/relation.*does not exist|could not find the table/i.test(msg)) {
    throw new Problem(
      503,
      "Automations database migration has not been applied yet. Run supabase/migrations/20261228120000_automations.sql.",
      { code: "migration_pending" },
    );
  }
  throw new Problem(503, fallback);
}

export async function writeAuditLog(entry: {
  userId: string;
  automationId?: string | null;
  runId?: string | null;
  actor: "user" | "system" | "scheduler" | "webhook" | "admin";
  action: string;
  detail?: Record<string, unknown>;
}) {
  const db = database();
  await db
    .from("automation_audit_logs")
    .insert({
      user_id: entry.userId,
      automation_id: entry.automationId ?? null,
      run_id: entry.runId ?? null,
      actor: entry.actor,
      action: entry.action,
      detail: entry.detail ?? {},
    })
    .then(() => {}, () => {});
}

export async function getAutomationSettings() {
  const db = database();
  const res = await db
    .from("automation_settings")
    .select("*")
    .eq("singleton", true)
    .maybeSingle();
  if (res.error) {
    dbError(res.error, "Unable to read automation control plane settings.");
  }
  return {
    killSwitch: Boolean(res.data?.kill_switch),
    killSwitchReason: String(res.data?.kill_switch_reason ?? ""),
    globalMaxConcurrent: Number(res.data?.global_max_concurrent ?? 6),
    perUserMaxAutomations: Number(res.data?.per_user_max_automations ?? 25),
    perUserMaxConcurrent: Number(res.data?.per_user_max_concurrent ?? 2),
    perUserDailyRuns: Number(res.data?.per_user_daily_runs ?? 48),
  };
}

export async function updateAutomationSettings(patch: {
  killSwitch?: boolean;
  killSwitchReason?: string;
  globalMaxConcurrent?: number;
}) {
  const db = database();
  const payload: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (typeof patch.killSwitch === "boolean") payload.kill_switch = patch.killSwitch;
  if (typeof patch.killSwitchReason === "string") {
    payload.kill_switch_reason = patch.killSwitchReason.slice(0, 300);
  }
  if (typeof patch.globalMaxConcurrent === "number") {
    payload.global_max_concurrent = Math.max(1, Math.min(20, Math.floor(patch.globalMaxConcurrent)));
  }
  const res = await db
    .from("automation_settings")
    .update(payload)
    .eq("singleton", true)
    .select("*")
    .single();
  dbError(res.error, "Unable to update automation settings.");
  return res.data;
}

export async function getDashboardSummary(userId: string): Promise<DashboardSummary> {
  const db = database();
  const res = await db.rpc("automation_dashboard_summary", { p_user_id: userId });
  if (res.error) {
    dbError(res.error, "Unable to load automation summary.");
  }
  const d = (res.data ?? {}) as Partial<DashboardSummary>;
  return {
    total: Number(d.total ?? 0),
    active: Number(d.active ?? 0),
    paused: Number(d.paused ?? 0),
    disabled: Number(d.disabled ?? 0),
    running: Number(d.running ?? 0),
    awaitingApproval: Number(d.awaitingApproval ?? 0),
    completed: Number(d.completed ?? 0),
    failed: Number(d.failed ?? 0),
    deadLetter: Number(d.deadLetter ?? 0),
    unreadNotifications: Number(d.unreadNotifications ?? 0),
    killSwitch: Boolean(d.killSwitch),
    globalMaxConcurrent: Number(d.globalMaxConcurrent ?? 6),
  };
}

export async function listAutomationsDashboard(
  userId: string,
  options: { search?: string; status?: string; limit?: number } = {},
) {
  const db = database();
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));

  let autoQuery = db
    .from("automations")
    .select(
      "id,user_id,name,description,instructions,template_id,status,trigger_type,schedule_config,timezone,event_conditions,capabilities,required_tools,target_ref,permissions,notifications,hooks,budget,webhook_key_version,conversation_id,next_run_at,last_run_at,last_status,last_error,total_runs,success_count,failure_count,consecutive_failures,created_at,updated_at",
    )
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(limit);

  if (options.status && ["active", "paused", "disabled"].includes(options.status)) {
    autoQuery = autoQuery.eq("status", options.status);
  }

  let runsQuery = db
    .from("automation_runs")
    .select(
      "id,automation_id,user_id,status,trigger_source,idempotency_key,attempt,max_attempts,scheduled_for,started_at,finished_at,output_summary,output_data,error_message,runtime_limitation,neurons_estimated,duration_ms,before_hook_result,after_hook_result,conversation_id,created_at",
    )
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(40);

  if (
    options.status &&
    ["queued", "running", "awaiting_approval", "completed", "failed", "cancelled", "dead_letter"].includes(
      options.status,
    )
  ) {
    runsQuery = runsQuery.eq("status", options.status);
  }

  const [summary, autoRes, runsRes, notifRes] = await Promise.all([
    getDashboardSummary(userId),
    autoQuery,
    runsQuery,
    db
      .from("automation_notifications")
      .select("id,automation_id,run_id,conversation_id,kind,severity,title,body,read_at,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(30),
  ]);

  dbError(autoRes.error, "Unable to list automations.");
  dbError(runsRes.error, "Unable to list automation runs.");
  if (notifRes.error) {
    logDiagnosticEvent("warn", {
      scope: "automations",
      event: "notifications_query_failed",
      errorCode: notifRes.error.code ?? null,
      errorCategory: notifRes.error.message ?? "db_error",
    });
  }

  const allLoaded = autoRes.data ?? [];
  const automationNames: Record<string, string> = {};
  for (const a of allLoaded) {
    automationNames[String(a.id)] = String(a.name ?? "Automation");
  }

  const search = options.search?.trim().toLowerCase() ?? "";
  const automations = allLoaded.filter((a) => {
    if (!search) return true;
    return (
      String(a.name ?? "").toLowerCase().includes(search) ||
      String(a.instructions ?? "").toLowerCase().includes(search) ||
      String(a.template_id ?? "").toLowerCase().includes(search)
    );
  });

  return {
    summary,
    automations,
    automationNames,
    runs: runsRes.data ?? [],
    notifications: notifRes.data ?? [],
  };
}

export async function getAutomationDetail(userId: string, automationId: string) {
  const db = database();
  const [autoRes, runsRes, eventsRes, auditRes] = await Promise.all([
    db
      .from("automations")
      .select("*")
      .eq("user_id", userId)
      .eq("id", automationId)
      .maybeSingle(),
    db
      .from("automation_runs")
      .select("*")
      .eq("user_id", userId)
      .eq("automation_id", automationId)
      .order("created_at", { ascending: false })
      .limit(30),
    db
      .from("automation_events")
      .select("id,event_id,source,signature_valid,run_id,status,received_at")
      .eq("user_id", userId)
      .eq("automation_id", automationId)
      .order("received_at", { ascending: false })
      .limit(20),
    db
      .from("automation_audit_logs")
      .select("id,actor,action,detail,run_id,created_at")
      .eq("user_id", userId)
      .eq("automation_id", automationId)
      .order("created_at", { ascending: false })
      .limit(30),
  ]);
  dbError(autoRes.error, "Unable to load automation.");
  if (!autoRes.data) throw new Problem(404, "Automation not found.");
  const row = autoRes.data as AutomationRow;
  // Never leak webhook_token_hash to client.
  const { webhook_token_hash: _hidden, ...safe } = row;
  void _hidden;
  return {
    automation: { ...safe, hasWebhookToken: Boolean(row.webhook_token_hash) },
    runs: runsRes.data ?? [],
    events: eventsRes.data ?? [],
    auditLogs: auditRes.data ?? [],
  };
}

/**
 * Deterministic-first NL interpreter; invokes Qwen only when ambiguous and budget allows.
 */
export async function interpretAutomationPrompt(
  prompt: string,
  defaultTimezone = "UTC",
  useAiFallback = true,
  signal?: AbortSignal,
  userId?: string,
): Promise<ParsedAutomationDraft> {
  const base = parseAutomationPrompt(prompt, defaultTimezone);
  if (!useAiFallback || base.confidence === "high" || !signal) {
    return base;
  }
  const available = await isWorkersAiAvailable();
  if (!available) return base;
  const quota = await checkAccountWideWorkersAiQuota(Date.now(), true).catch(() => null);
  if (!quota?.verified || quota.remainingNeurons < 600) return base;

  try {
    let out = "";
    const res = await complete(
      [
        {
          role: "system",
          content:
            "Convert the user's automation request into ONE compact JSON object with optional fields: name (string), templateId (website_monitor|api_health_monitor|scheduled_reminder|conditional_notification|recurring_report|daily_research|pr_review|code_maintenance|bug_fix|auto_coding|auto_testing), triggerType (manual|once|recurring|webhook|condition), frequency (manual|once|interval|daily|weekly), intervalMinutes (int>=5), hour (0-23), minute (0-59), url (https://...), instructions (string). Return JSON only.",
        },
        { role: "user", content: prompt.slice(0, 1200) },
      ],
      AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      (c) => { out += c; },
      true,
      undefined,
      undefined,
      { taskCategory: "conversation", allowContinuation: false },
    );
    if (userId) {
      await meterBackgroundWorkersAiCall({
        userId,
        inputTokens: res.input ?? res.estimatedInput ?? Math.ceil(prompt.length / 3.5),
        outputTokens: res.output ?? res.estimatedOutput ?? Math.ceil((res.text || out).length / 3.5),
        status: "done",
      });
    }
    const parsed = z
      .object({
        name: z.string().min(1).max(120).optional(),
        templateId: z.string().optional(),
        triggerType: z.enum(["manual", "once", "recurring", "webhook", "condition"]).optional(),
        frequency: z.enum(["manual", "once", "interval", "daily", "weekly"]).optional(),
        intervalMinutes: z.number().int().min(5).max(10080).optional(),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        url: z.string().url().optional(),
        instructions: z.string().min(1).max(6000).optional(),
      })
      .safeParse(JSON.parse(res.text || out));

    if (!parsed.success) return base;
    const p = parsed.data;
    const tpl = p.templateId ? getAutomationTemplate(p.templateId) : undefined;
    const merged: AutomationCreateInput = {
      ...base.draft,
      ...(p.name ? { name: p.name } : {}),
      ...(tpl ? { templateId: tpl.id, capabilities: tpl.defaults.capabilities, requiredTools: tpl.defaults.requiredTools } : {}),
      ...(p.triggerType ? { triggerType: p.triggerType } : {}),
      ...(p.instructions ? { instructions: p.instructions } : {}),
      scheduleConfig: {
        ...base.draft.scheduleConfig,
        ...(p.frequency ? { frequency: p.frequency } : {}),
        ...(p.intervalMinutes ? { intervalMinutes: p.intervalMinutes } : {}),
        ...(typeof p.hour === "number" ? { hour: p.hour } : {}),
        ...(typeof p.minute === "number" ? { minute: p.minute } : {}),
      },
      ...(p.url && validateMonitorUrl(p.url).ok
        ? {
            eventConditions: { ...base.draft.eventConditions, url: p.url },
            targetRef: { ...base.draft.targetRef, url: p.url },
          }
        : {}),
    };
    return {
      ...base,
      draft: merged,
      confidence: "medium",
    };
  } catch {
    return base;
  }
}

export async function createAutomation(
  userId: string,
  rawInput: AutomationCreateInput,
  options: { generateWebhookToken?: boolean } = {},
) {
  const input = automationCreateSchema.parse(rawInput);
  validateAutomationConfig(input);
  const timezone = resolveTimezone(input.timezone);
  const settings = await getAutomationSettings();
  const db = database();

  const countRes = await db
    .from("automations")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);
  dbError(countRes.error, "Unable to check automation quota.");
  if ((countRes.count ?? 0) >= settings.perUserMaxAutomations) {
    throw new Problem(
      429,
      `Automation limit reached (${settings.perUserMaxAutomations} per account). Delete or consolidate an automation first.`,
    );
  }

  const nextRun =
    input.status === "active"
      ? computeNextRunAt(input.triggerType, input.scheduleConfig, timezone, new Date())
      : null;

  let plainWebhookToken: string | undefined;
  let webhookTokenHash: string | null = null;
  if (input.triggerType === "webhook" || options.generateWebhookToken) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    plainWebhookToken = `orv_wh_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    webhookTokenHash = await sha256Hex(plainWebhookToken);
  }

  const insertRes = await db
    .from("automations")
    .insert({
      user_id: userId,
      name: input.name,
      description: input.description,
      instructions: input.instructions,
      template_id: input.templateId ?? null,
      status: input.status,
      trigger_type: input.triggerType,
      schedule_config: input.scheduleConfig,
      timezone,
      event_conditions: input.eventConditions,
      capabilities: input.capabilities,
      required_tools: input.requiredTools,
      target_ref: input.targetRef,
      permissions: input.permissions,
      notifications: input.notifications,
      hooks: input.hooks,
      budget: input.budget,
      webhook_token_hash: webhookTokenHash,
      conversation_id: input.conversationId ?? null,
      next_run_at: nextRun ? nextRun.toISOString() : null,
    })
    .select("*")
    .single();
  dbError(insertRes.error, "Unable to create automation.");

  const row = insertRes.data as AutomationRow;
  await writeAuditLog({
    userId,
    automationId: row.id,
    actor: "user",
    action: "create",
    detail: { triggerType: row.trigger_type, status: row.status, templateId: row.template_id },
  });

  const { webhook_token_hash: _hidden, ...safe } = row;
  void _hidden;
  return {
    automation: { ...safe, hasWebhookToken: Boolean(row.webhook_token_hash) },
    ...(plainWebhookToken ? { webhookToken: plainWebhookToken } : {}),
  };
}

export async function updateAutomation(
  userId: string,
  automationId: string,
  rawPatch: AutomationUpdateInput,
  options: { rotateWebhookToken?: boolean } = {},
) {
  const patch = automationUpdateSchema.parse(rawPatch);
  validateAutomationConfig(patch);
  const db = database();
  const existingRes = await db
    .from("automations")
    .select("*")
    .eq("user_id", userId)
    .eq("id", automationId)
    .maybeSingle();
  dbError(existingRes.error, "Unable to load automation.");
  if (!existingRes.data) throw new Problem(404, "Automation not found.");
  const existing = existingRes.data as AutomationRow;

  const status = patch.status ?? existing.status;
  const triggerType = patch.triggerType ?? existing.trigger_type;
  const mergedSchedule = patch.scheduleConfig
    ? ({ ...(existing.schedule_config ?? {}), ...patch.scheduleConfig } as ScheduleConfig)
    : (existing.schedule_config as ScheduleConfig);
  const mergedEventConditions = patch.eventConditions
    ? { ...(existing.event_conditions ?? {}), ...patch.eventConditions }
    : undefined;
  const mergedTargetRef = patch.targetRef
    ? { ...(existing.target_ref ?? {}), ...patch.targetRef }
    : undefined;
  const mergedPermissions = patch.permissions
    ? { ...(existing.permissions ?? {}), ...patch.permissions }
    : undefined;
  const mergedNotifications = patch.notifications
    ? { ...(existing.notifications ?? {}), ...patch.notifications }
    : undefined;
  const mergedHooks = patch.hooks
    ? {
        ...(existing.hooks ?? {}),
        ...(patch.hooks.before
          ? { before: { ...(existing.hooks?.before ?? {}), ...patch.hooks.before } }
          : {}),
        ...(patch.hooks.after
          ? { after: { ...(existing.hooks?.after ?? {}), ...patch.hooks.after } }
          : {}),
      }
    : undefined;
  const mergedBudget = patch.budget
    ? { ...(existing.budget ?? {}), ...patch.budget }
    : undefined;
  const timezone = resolveTimezone(patch.timezone ?? existing.timezone);

  const scheduleChanged =
    patch.status !== undefined ||
    patch.triggerType !== undefined ||
    patch.scheduleConfig !== undefined ||
    patch.timezone !== undefined;

  const nextRun =
    status !== "active"
      ? null
      : scheduleChanged || !existing.next_run_at
        ? computeNextRunAt(triggerType, mergedSchedule, timezone, new Date())
        : new Date(existing.next_run_at);

  const updatePayload: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
    next_run_at: nextRun && Number.isFinite(nextRun.getTime()) ? nextRun.toISOString() : null,
  };
  if (patch.name !== undefined) updatePayload.name = patch.name;
  if (patch.description !== undefined) updatePayload.description = patch.description;
  if (patch.instructions !== undefined) updatePayload.instructions = patch.instructions;
  if (patch.templateId !== undefined) updatePayload.template_id = patch.templateId;
  if (patch.status !== undefined) updatePayload.status = patch.status;
  if (patch.triggerType !== undefined) updatePayload.trigger_type = patch.triggerType;
  if (patch.scheduleConfig !== undefined) updatePayload.schedule_config = mergedSchedule;
  if (patch.timezone !== undefined) updatePayload.timezone = timezone;
  if (mergedEventConditions !== undefined) updatePayload.event_conditions = mergedEventConditions;
  if (patch.capabilities !== undefined) updatePayload.capabilities = patch.capabilities;
  if (patch.requiredTools !== undefined) updatePayload.required_tools = patch.requiredTools;
  if (mergedTargetRef !== undefined) updatePayload.target_ref = mergedTargetRef;
  if (mergedPermissions !== undefined) updatePayload.permissions = mergedPermissions;
  if (mergedNotifications !== undefined) updatePayload.notifications = mergedNotifications;
  if (mergedHooks !== undefined) updatePayload.hooks = mergedHooks;
  if (mergedBudget !== undefined) updatePayload.budget = mergedBudget;
  if (patch.conversationId !== undefined) updatePayload.conversation_id = patch.conversationId;

  let newWebhookToken: string | undefined;
  if (options.rotateWebhookToken) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    newWebhookToken = `orv_wh_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    updatePayload.webhook_token_hash = await sha256Hex(newWebhookToken);
    updatePayload.webhook_key_version = (existing.webhook_key_version ?? 1) + 1;
  }

  const res = await db
    .from("automations")
    .update(updatePayload)
    .eq("user_id", userId)
    .eq("id", automationId)
    .select("*")
    .single();
  dbError(res.error, "Unable to update automation.");

  await writeAuditLog({
    userId,
    automationId,
    actor: "user",
    action: patch.status ? `status:${patch.status}` : "update",
    detail: { rotatedToken: Boolean(newWebhookToken) },
  });

  const row = res.data as AutomationRow;
  const { webhook_token_hash: _hidden, ...safe } = row;
  void _hidden;
  return {
    automation: { ...safe, hasWebhookToken: Boolean(row.webhook_token_hash) },
    ...(newWebhookToken ? { webhookToken: newWebhookToken } : {}),
  };
}

export async function duplicateAutomation(userId: string, automationId: string) {
  const { automation } = await getAutomationDetail(userId, automationId);
  return createAutomation(userId, {
    name: `${automation.name.slice(0, 108)} (Copy)`,
    description: automation.description,
    instructions: automation.instructions,
    templateId: automation.template_id,
    status: "paused",
    triggerType: automation.trigger_type,
    scheduleConfig: automation.schedule_config as ScheduleConfig,
    timezone: automation.timezone,
    eventConditions: automation.event_conditions,
    capabilities: automation.capabilities as AutomationCreateInput["capabilities"],
    requiredTools: automation.required_tools as AutomationCreateInput["requiredTools"],
    targetRef: automation.target_ref,
    permissions: automation.permissions,
    notifications: {
      onSuccess: automation.notifications?.onSuccess ?? true,
      onFailure: automation.notifications?.onFailure ?? true,
      onCondition: automation.notifications?.onCondition ?? true,
      inApp: automation.notifications?.inApp ?? true,
      inChat: automation.notifications?.inChat ?? true,
    },
    hooks: automation.hooks,
    budget: automation.budget,
    conversationId: automation.conversation_id,
  });
}

export async function deleteAutomation(userId: string, automationId: string) {
  const db = database();
  const res = await db
    .from("automations")
    .delete()
    .eq("user_id", userId)
    .eq("id", automationId)
    .select("id")
    .maybeSingle();
  dbError(res.error, "Unable to delete automation.");
  if (!res.data) throw new Problem(404, "Automation not found.");
  await writeAuditLog({
    userId,
    automationId: null,
    actor: "user",
    action: "delete",
    detail: { deletedId: automationId },
  });
  return { ok: true, id: automationId };
}

export async function enqueueRun(params: {
  automation: AutomationRow;
  triggerSource: "manual" | "schedule" | "webhook" | "condition" | "retry" | "chat";
  idempotencyKey: string;
  inputPayload?: Record<string, unknown>;
  scheduledFor?: string | null;
  settings?: Awaited<ReturnType<typeof getAutomationSettings>>;
}) {
  const settings = params.settings ?? (await getAutomationSettings());
  if (settings.killSwitch) {
    throw new Problem(
      503,
      settings.killSwitchReason || "Automations are temporarily paused by the emergency kill switch.",
      { code: "kill_switch" },
    );
  }

  const db = database();
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const dailyCap = Math.min(
    settings.perUserDailyRuns,
    params.automation.budget?.maxRunsPerDay ?? settings.perUserDailyRuns,
  );
  const dailyRes = await db
    .from("automation_runs")
    .select("id", { count: "exact", head: true })
    .eq("automation_id", params.automation.id)
    .gte("created_at", since);
  dbError(dailyRes.error, "Unable to check daily execution budget.");
  if ((dailyRes.count ?? 0) >= dailyCap) {
    throw new Problem(429, `Daily automation run budget reached (${dailyCap}/day).`);
  }

  // Idempotent lookup first to avoid duplicate runs on retries.
  const existing = await db
    .from("automation_runs")
    .select("*")
    .eq("automation_id", params.automation.id)
    .eq("idempotency_key", params.idempotencyKey)
    .maybeSingle();
  if (existing.data) {
    return { run: existing.data, deduplicated: true };
  }

  const insert = await db
    .from("automation_runs")
    .insert({
      automation_id: params.automation.id,
      user_id: params.automation.user_id,
      status: "queued",
      trigger_source: params.triggerSource,
      idempotency_key: params.idempotencyKey,
      max_attempts: Math.max(1, Math.min(5, (params.automation.budget?.maxRetries ?? 2) + 1)),
      scheduled_for: params.scheduledFor ?? null,
      input_payload: params.inputPayload ?? {},
      conversation_id: params.automation.conversation_id ?? null,
    })
    .select("*")
    .single();
  if (insert.error && insert.error.code === "23505") {
    const again = await db
      .from("automation_runs")
      .select("*")
      .eq("automation_id", params.automation.id)
      .eq("idempotency_key", params.idempotencyKey)
      .single();
    return { run: again.data, deduplicated: true };
  }
  dbError(insert.error, "Unable to enqueue automation run.");
  return { run: insert.data, deduplicated: false };
}

async function processClaimedRun(params: {
  workerId: string;
  runId: string;
  automation: AutomationRow;
  inputPayload: Record<string, unknown>;
  attempt?: number;
  checkpoint?: Record<string, unknown>;
  approved?: boolean;
  signal: AbortSignal;
}) {
  const db = database();
  const attempt = Math.max(1, params.attempt ?? 1);
  const saveCheckpoint = async (cp: Record<string, unknown>) => {
    await db.rpc("automation_heartbeat_run", {
      p_worker_id: params.workerId,
      p_run_id: params.runId,
      p_lease_seconds: 90,
      p_checkpoint: cp,
    });
  };
  const result = await executeAutomation({
    automation: params.automation,
    runId: params.runId,
    inputPayload: params.inputPayload,
    approved: params.approved,
    attempt,
    checkpoint: params.checkpoint,
    onCheckpoint: saveCheckpoint,
    signal: params.signal,
  });

  if (result.steps.length > 0) {
    const stepRes = await db
      .from("automation_run_steps")
      .upsert(
        result.steps.map((s, idx) => ({
          run_id: params.runId,
          automation_id: params.automation.id,
          user_id: params.automation.user_id,
          step_index: idx,
          phase: s.phase,
          name: s.name,
          status: s.status,
          detail: s.detail,
          duration_ms: s.durationMs,
          meta: s.meta ?? {},
        })),
        { onConflict: "run_id,step_index" },
      );
    if (stepRes.error) {
      logDiagnosticEvent("warn", {
        scope: "run",
        event: "automation_steps_persist_failed",
        requestId: params.runId,
        errorCategory: stepRes.error.code ?? "db_error",
      });
    }
  }

  const retryDelaySeconds = Math.min(3600, 60 * Math.pow(2, Math.max(0, attempt - 1)));
  const finalStatusRes = await db.rpc("automation_complete_run", {
    p_worker_id: params.workerId,
    p_run_id: params.runId,
    p_outcome: result.outcome,
    p_summary: result.summary,
    p_data: result.data,
    p_error: result.error ?? null,
    p_neurons: result.neuronsEstimated,
    p_retry_delay_seconds: retryDelaySeconds,
    p_runtime_limitation: result.runtimeLimitation ?? null,
    p_before_hook: result.beforeHook,
    p_after_hook: result.afterHook,
  });
  if (finalStatusRes.error) {
    logDiagnosticEvent("warn", {
      scope: "run",
      event: "automation_complete_failed",
      requestId: params.runId,
      errorCategory: finalStatusRes.error.code ?? "lease_lost",
    });
    return { status: "lease_lost", result };
  }
  const finalStatus = String(finalStatusRes.data ?? result.outcome);

  const notifPrefs = (params.automation.notifications ?? {}) as {
    inApp?: boolean;
    quietHoursStart?: number;
    quietHoursEnd?: number;
    dedupeMinutes?: number;
  };
  const wantsNotify =
    (result.shouldNotify || finalStatus === "dead_letter") &&
    notifPrefs.inApp !== false;
  const isUrgent =
    finalStatus === "dead_letter" ||
    result.notificationKind === "approval_required" ||
    result.notificationSeverity === "error";
  const inQuietHours =
    !isUrgent &&
    isWithinQuietHours(
      new Date(),
      params.automation.timezone,
      notifPrefs.quietHoursStart,
      notifPrefs.quietHoursEnd,
    );

  if (wantsNotify && !inQuietHours) {
    const kind = finalStatus === "dead_letter" ? "dead_letter" : result.notificationKind;
    const title =
      finalStatus === "dead_letter"
        ? `${params.automation.name} moved to dead-letter`
        : result.notificationKind === "approval_required"
          ? `Approval required: ${params.automation.name}`
          : params.automation.name;
    const dedupeMinutes =
      typeof notifPrefs.dedupeMinutes === "number" ? notifPrefs.dedupeMinutes : 60;
    let isDuplicate = false;
    if (!isUrgent && dedupeMinutes > 0) {
      const sinceIso = new Date(Date.now() - dedupeMinutes * 60_000).toISOString();
      const recent = await db
        .from("automation_notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", params.automation.user_id)
        .eq("automation_id", params.automation.id)
        .eq("kind", kind)
        .eq("title", title)
        .gte("created_at", sinceIso);
      if (!recent.error && (recent.count ?? 0) > 0) isDuplicate = true;
    }
    if (!isDuplicate) {
      const notifRes = await db.from("automation_notifications").insert({
        user_id: params.automation.user_id,
        automation_id: params.automation.id,
        run_id: params.runId,
        conversation_id: params.automation.conversation_id ?? null,
        kind,
        severity: finalStatus === "dead_letter" ? "error" : result.notificationSeverity,
        title,
        body: result.summary.slice(0, 1800),
        meta: { status: finalStatus, neurons: result.neuronsEstimated },
      });
      if (notifRes.error) {
        logDiagnosticEvent("warn", {
          scope: "automations",
          event: "notification_insert_failed",
          requestId: params.runId,
          errorCode: notifRes.error.code ?? null,
          errorCategory: notifRes.error.message ?? "db_error",
        });
      }
    }
  }

  logDiagnosticEvent(finalStatus === "failed" || finalStatus === "dead_letter" ? "warn" : "info", {
    scope: "run",
    event: "automation_run",
    requestId: params.runId,
    kind: params.automation.template_id ?? "custom",
    errorCategory: finalStatus,
    estimatedNeurons: result.neuronsEstimated,
  });

  return { status: finalStatus, result };
}

export async function runAutomationNow(
  userId: string,
  automationId: string,
  options: {
    idempotencyKey?: string;
    inputPayload?: Record<string, unknown>;
    approved?: boolean;
    signal: AbortSignal;
  },
) {
  const db = database();
  const autoRes = await db
    .from("automations")
    .select("*")
    .eq("user_id", userId)
    .eq("id", automationId)
    .maybeSingle();
  dbError(autoRes.error, "Unable to load automation.");
  if (!autoRes.data) throw new Problem(404, "Automation not found.");
  const automation = autoRes.data as AutomationRow;
  const settings = await getAutomationSettings();
  const key = options.idempotencyKey?.trim() || `manual:${crypto.randomUUID()}`;
  const enqueued = await enqueueRun({
    automation,
    triggerSource: "manual",
    idempotencyKey: key,
    inputPayload: options.inputPayload,
    settings,
  });
  if (enqueued.deduplicated) {
    return { run: enqueued.run, deduplicated: true };
  }

  // Enforce global & per-user concurrency before executing inline.
  const nowIso = new Date().toISOString();
  const [globalActive, userActive] = await Promise.all([
    db
      .from("automation_runs")
      .select("id", { count: "exact", head: true })
      .eq("status", "running")
      .or(`lease_expires_at.is.null,lease_expires_at.gt.${nowIso}`),
    db
      .from("automation_runs")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("status", "running")
      .or(`lease_expires_at.is.null,lease_expires_at.gt.${nowIso}`),
  ]);
  if (
    (globalActive.count ?? 0) >= settings.globalMaxConcurrent ||
    (userActive.count ?? 0) >= settings.perUserMaxConcurrent
  ) {
    return { run: enqueued.run, deduplicated: false, status: "queued" };
  }

  const workerId = `inline:${crypto.randomUUID().slice(0, 12)}`;
  const claimRes = await db
    .from("automation_runs")
    .update({
      status: "running",
      attempt: 1,
      lease_owner: workerId,
      lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
      heartbeat_at: nowIso,
      started_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", enqueued.run.id)
    .eq("status", "queued")
    .select("*")
    .maybeSingle();

  if (!claimRes.data) {
    return { run: enqueued.run, deduplicated: false };
  }

  let processed: Awaited<ReturnType<typeof processClaimedRun>>;
  try {
    processed = await processClaimedRun({
      workerId,
      runId: enqueued.run.id,
      automation,
      inputPayload: options.inputPayload ?? {},
      attempt: 1,
      approved: options.approved,
      signal: options.signal,
    });
  } catch (err) {
    // Release lease immediately on unexpected exceptions so user slots aren't stuck for 90s.
    await db
      .rpc("automation_complete_run", {
        p_worker_id: workerId,
        p_run_id: enqueued.run.id,
        p_outcome: "failed",
        p_error: err instanceof Error ? err.message.slice(0, 500) : "Unexpected execution error.",
      })
      .then(() => {}, () => {});
    throw err;
  }

  await writeAuditLog({
    userId,
    automationId,
    runId: enqueued.run.id,
    actor: "user",
    action: "run_now",
    detail: { status: processed.status },
  });

  const refreshed = await db
    .from("automation_runs")
    .select("*")
    .eq("id", enqueued.run.id)
    .single();
  return { run: refreshed.data ?? enqueued.run, deduplicated: false, status: processed.status };
}

export async function controlAutomationRun(
  userId: string,
  runId: string,
  action: "cancel" | "approve" | "reject" | "retry",
  signal: AbortSignal,
) {
  const db = database();
  const runRes = await db
    .from("automation_runs")
    .select("*")
    .eq("user_id", userId)
    .eq("id", runId)
    .maybeSingle();
  dbError(runRes.error, "Unable to load run.");
  if (!runRes.data) throw new Problem(404, "Execution run not found.");
  const run = runRes.data;

  if (action === "cancel") {
    if (!["queued", "running", "awaiting_approval", "paused"].includes(run.status)) {
      throw new Problem(409, `Cannot cancel a run in state "${run.status}".`);
    }
    const cancelled = await db
      .from("automation_runs")
      .update({
        status: "cancelled",
        lease_owner: null,
        lease_expires_at: null,
        finished_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("user_id", userId)
      .in("status", ["queued", "running", "awaiting_approval", "paused"])
      .select("id")
      .maybeSingle();
    if (!cancelled.data) {
      throw new Problem(409, "Run state changed before cancellation could complete.");
    }
    await db
      .from("automations")
      .update({ last_status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", run.automation_id)
      .eq("user_id", userId);
    await writeAuditLog({ userId, automationId: run.automation_id, runId, actor: "user", action: "cancel_run" });
    return { ok: true, status: "cancelled" };
  }

  if (action === "reject") {
    if (run.status !== "awaiting_approval") {
      throw new Problem(409, "Run is not awaiting approval.");
    }
    const rejected = await db
      .from("automation_runs")
      .update({
        status: "cancelled",
        output_summary: "Execution rejected by user at approval gate.",
        finished_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("user_id", userId)
      .eq("status", "awaiting_approval")
      .select("id")
      .maybeSingle();
    if (!rejected.data) {
      throw new Problem(409, "Run is no longer awaiting approval.");
    }
    await db
      .from("automations")
      .update({ last_status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", run.automation_id)
      .eq("user_id", userId);
    await writeAuditLog({ userId, automationId: run.automation_id, runId, actor: "user", action: "reject_run" });
    return { ok: true, status: "cancelled" };
  }

  const autoRes = await db
    .from("automations")
    .select("*")
    .eq("user_id", userId)
    .eq("id", run.automation_id)
    .maybeSingle();
  dbError(autoRes.error, "Unable to load parent automation.");
  if (!autoRes.data) throw new Problem(404, "Parent automation not found.");
  const automation = autoRes.data as AutomationRow;

  if (action === "approve") {
    const settings = await getAutomationSettings();
    if (settings.killSwitch) {
      throw new Problem(
        503,
        settings.killSwitchReason || "Automations are temporarily paused by the emergency kill switch.",
        { code: "kill_switch" },
      );
    }
    if (run.status !== "awaiting_approval") {
      throw new Problem(409, "Run is not awaiting approval.");
    }
    const workerId = `approve:${crypto.randomUUID().slice(0, 12)}`;
    const claimed = await db
      .from("automation_runs")
      .update({
        status: "running",
        lease_owner: workerId,
        lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
        heartbeat_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("user_id", userId)
      .eq("status", "awaiting_approval")
      .select("id")
      .maybeSingle();
    if (!claimed.data) {
      throw new Problem(409, "Run was already approved or changed state.");
    }
    let out: Awaited<ReturnType<typeof processClaimedRun>>;
    try {
      out = await processClaimedRun({
        workerId,
        runId,
        automation,
        inputPayload: (run.input_payload ?? {}) as Record<string, unknown>,
        attempt: Math.max(1, Number(run.attempt ?? 1)),
        checkpoint: (run.checkpoint ?? {}) as Record<string, unknown>,
        approved: true,
        signal,
      });
    } catch (err) {
      await db
        .rpc("automation_complete_run", {
          p_worker_id: workerId,
          p_run_id: runId,
          p_outcome: "failed",
          p_error: err instanceof Error ? err.message.slice(0, 500) : "Unexpected execution error.",
        })
        .then(() => {}, () => {});
      throw err;
    }
    await writeAuditLog({ userId, automationId: run.automation_id, runId, actor: "user", action: "approve_run", detail: { status: out.status } });
    return { ok: true, status: out.status };
  }

  // retry
  if (!["failed", "dead_letter", "cancelled"].includes(run.status)) {
    throw new Problem(409, "Only failed, dead-letter, or cancelled runs can be retried.");
  }
  return runAutomationNow(userId, automation.id, {
    idempotencyKey: `retry:${runId}:${Date.now()}`,
    inputPayload: (run.input_payload ?? {}) as Record<string, unknown>,
    signal,
  });
}

export async function getRunDetail(userId: string, runId: string) {
  const db = database();
  const [runRes, stepsRes] = await Promise.all([
    db.from("automation_runs").select("*").eq("user_id", userId).eq("id", runId).maybeSingle(),
    db
      .from("automation_run_steps")
      .select("*")
      .eq("user_id", userId)
      .eq("run_id", runId)
      .order("step_index", { ascending: true }),
  ]);
  dbError(runRes.error, "Unable to load execution run.");
  if (!runRes.data) throw new Problem(404, "Execution run not found.");
  return { run: runRes.data, steps: stepsRes.data ?? [] };
}

export async function ingestWebhookEvent(params: {
  automationId: string;
  rawBody: string;
  headers: Headers;
  payload: Record<string, unknown>;
}) {
  const db = database();
  const autoRes = await db
    .from("automations")
    .select("*")
    .eq("id", params.automationId)
    .maybeSingle();
  dbError(autoRes.error, "Unable to verify webhook endpoint.");
  if (!autoRes.data) {
    throw new Problem(404, "Webhook endpoint not found.");
  }
  const automation = autoRes.data as AutomationRow;
  if (automation.trigger_type !== "webhook") {
    throw new Problem(400, "This automation is not configured for webhook triggers.");
  }
  if (automation.status !== "active") {
    throw new Problem(409, "Automation is paused or disabled.");
  }

  const verify = await verifyWebhookSignature({
    rawBody: params.rawBody,
    timestampHeader: params.headers.get("x-orivelo-timestamp"),
    signatureHeader: params.headers.get("x-orivelo-signature"),
    bearerHeader: params.headers.get("authorization"),
    automationId: automation.id,
    keyVersion: automation.webhook_key_version ?? 1,
    storedTokenHash: automation.webhook_token_hash,
  });
  if (!verify.ok) {
    throw new Problem(401, verify.reason, { code: "webhook_unauthorized" });
  }

  const incomingEventType =
    params.headers.get("x-github-event")?.trim().slice(0, 60) ||
    params.headers.get("x-orivelo-event-type")?.trim().slice(0, 60) ||
    (typeof params.payload.event === "string" ? params.payload.event.trim().slice(0, 60) : "") ||
    verify.method;
  const expectedEventType = automation.event_conditions?.eventType?.trim();
  const isFiltered =
    Boolean(expectedEventType) &&
    incomingEventType.toLowerCase() !== expectedEventType!.toLowerCase();

  const rawEventId =
    params.headers.get("x-orivelo-event-id")?.trim() ||
    params.headers.get("x-github-delivery")?.trim() ||
    (await sha256Hex(`${params.automationId}:${params.rawBody}`)).slice(0, 48);

  const eventInsert = await db
    .from("automation_events")
    .insert({
      automation_id: automation.id,
      user_id: automation.user_id,
      event_id: rawEventId.slice(0, 160),
      source: incomingEventType,
      signature_valid: true,
      payload: params.payload,
      status: isFiltered ? "filtered" : "accepted",
    })
    .select("id")
    .single();

  if (eventInsert.error && eventInsert.error.code === "23505") {
    return { ok: true, deduplicated: true, eventId: rawEventId };
  }
  dbError(eventInsert.error, "Unable to persist webhook event.");

  if (isFiltered) {
    return {
      ok: true,
      filtered: true,
      deduplicated: false,
      eventId: rawEventId,
      reason: `Event "${incomingEventType}" did not match filter "${expectedEventType}".`,
    };
  }

  let enqueued: Awaited<ReturnType<typeof enqueueRun>>;
  try {
    enqueued = await enqueueRun({
      automation,
      triggerSource: "webhook",
      idempotencyKey: `wh:${rawEventId}`,
      inputPayload: params.payload,
    });
  } catch (err) {
    // Roll back accepted event row so legitimate webhook retries are not permanently deduplicated.
    if (eventInsert.data?.id) {
      await db
        .from("automation_events")
        .delete()
        .eq("id", eventInsert.data.id)
        .then(() => {}, () => {});
    }
    throw err;
  }

  if (eventInsert.data?.id && enqueued.run?.id) {
    await db
      .from("automation_events")
      .update({ run_id: enqueued.run.id })
      .eq("id", eventInsert.data.id);
  }

  await writeAuditLog({
    userId: automation.user_id,
    automationId: automation.id,
    runId: enqueued.run?.id ?? null,
    actor: "webhook",
    action: "webhook_triggered",
    detail: { eventId: rawEventId, method: verify.method },
  });

  return { ok: true, deduplicated: enqueued.deduplicated, runId: enqueued.run?.id, eventId: rawEventId };
}

/**
 * Background Cron / Scheduler Dispatcher.
 * 1. Materializes due scheduled automations atomically & advances `next_run_at`.
 * 2. Claims queued or expired-lease runs via `automation_claim_due` (respecting kill switch & concurrency).
 * 3. Executes up to `maxBatch` runs within bounded time budget.
 */
export async function dispatchDueAutomations(options: {
  workerId?: string;
  maxBatch?: number;
  signal?: AbortSignal;
} = {}) {
  const settings = await getAutomationSettings();
  if (settings.killSwitch) {
    return { skipped: true, reason: "kill_switch", materialized: 0, processed: 0 };
  }
  const db = database();
  const workerId = options.workerId ?? `cron:${crypto.randomUUID().slice(0, 12)}`;
  const maxBatch = Math.max(1, Math.min(8, options.maxBatch ?? 4));
  const now = new Date();
  let materialized = 0;

  // Step 1: Materialize due scheduled automations
  const dueRes = await db
    .from("automations")
    .select("*")
    .eq("status", "active")
    .not("next_run_at", "is", null)
    .lte("next_run_at", now.toISOString())
    .order("next_run_at", { ascending: true })
    .limit(10);

  if (dueRes.error) {
    logDiagnosticEvent("error", {
      scope: "automations",
      event: "dispatch_due_query_failed",
      errorCode: dueRes.error.code ?? null,
      errorCategory: dueRes.error.message ?? "db_error",
    });
  } else if (Array.isArray(dueRes.data)) {
    for (const row of dueRes.data as AutomationRow[]) {
      const dueAt = row.next_run_at!;
      const schedule = row.schedule_config as ScheduleConfig;
      const next =
        row.trigger_type === "once"
          ? null
          : computeNextRunAt(row.trigger_type, schedule, row.timezone, now);

      // Optimistic CAS update prevents duplicate schedule enqueues across concurrent cron ticks.
      const advanced = await db
        .from("automations")
        .update({
          next_run_at: next ? next.toISOString() : null,
          ...(row.trigger_type === "once" ? { status: "paused" } : {}),
          updated_at: now.toISOString(),
        })
        .eq("id", row.id)
        .eq("status", "active")
        .eq("next_run_at", dueAt)
        .select("id")
        .maybeSingle();

      if (!advanced.data) continue;

      try {
        await enqueueRun({
          automation: row,
          triggerSource: row.trigger_type === "condition" ? "condition" : "schedule",
          idempotencyKey: `sched:${dueAt}`,
          scheduledFor: dueAt,
          settings,
        });
        materialized += 1;
      } catch (err) {
        const isTransient =
          !(err instanceof Problem) ||
          (err.status !== 429 && err.code !== "kill_switch");
        if (isTransient) {
          // Restore due slot on transient DB/enqueue failures so the run is not silently dropped.
          const rollbackQuery = db
            .from("automations")
            .update({
              next_run_at: dueAt,
              ...(row.trigger_type === "once" ? { status: "active" } : {}),
              updated_at: new Date().toISOString(),
            })
            .eq("id", row.id);
          await (next
            ? rollbackQuery.eq("next_run_at", next.toISOString())
            : rollbackQuery.is("next_run_at", null)
          ).then(() => {}, () => {});
        }
        logDiagnosticEvent("warn", {
          scope: "automations",
          event: "automation_schedule_skipped",
          requestId: row.id,
          errorCategory: err instanceof Problem ? (err.code ?? `http_${err.status}`) : "enqueue_failed",
        });
      }
    }
  }

  // Step 2: Claim and execute ready/reclaimed runs
  let processed = 0;
  const results: Array<{ runId: string; status: string; reclaimed: boolean }> = [];
  for (let i = 0; i < maxBatch; i++) {
    if (options.signal?.aborted) break;
    const claim = await db.rpc("automation_claim_due", {
      p_worker_id: workerId,
      p_lease_seconds: 90,
    });
    if (claim.error || !Array.isArray(claim.data) || claim.data.length === 0) break;
    const claimed = claim.data[0] as {
      run_id: string;
      automation_id: string;
      user_id: string;
      attempt: number;
      checkpoint: Record<string, unknown>;
      input_payload: Record<string, unknown>;
      reclaimed: boolean;
    };
    const autoRes = await db
      .from("automations")
      .select("*")
      .eq("id", claimed.automation_id)
      .maybeSingle();
    if (!autoRes.data) {
      await db.rpc("automation_complete_run", {
        p_worker_id: workerId,
        p_run_id: claimed.run_id,
        p_outcome: "failed",
        p_error: "Parent automation was deleted.",
      });
      continue;
    }
    const out = await processClaimedRun({
      workerId,
      runId: claimed.run_id,
      automation: autoRes.data as AutomationRow,
      inputPayload: claimed.input_payload ?? {},
      attempt: Math.max(1, Number(claimed.attempt ?? 1)),
      checkpoint: claimed.checkpoint ?? {},
      signal: options.signal ?? AbortSignal.timeout(45_000),
    });
    processed += 1;
    results.push({ runId: claimed.run_id, status: out.status, reclaimed: claimed.reclaimed });
  }

  return { skipped: false, materialized, processed, results };
}

export async function pauseAllUserAutomations(userId: string) {
  const db = database();
  const res = await db
    .from("automations")
    .update({
      status: "paused",
      next_run_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId)
    .eq("status", "active")
    .select("id");
  dbError(res.error, "Unable to pause automations.");
  const count = Array.isArray(res.data) ? res.data.length : 0;
  await writeAuditLog({
    userId,
    actor: "user",
    action: "pause_all",
    detail: { pausedCount: count },
  });
  return { ok: true, pausedCount: count };
}

export async function markNotificationsRead(userId: string, notificationIds?: string[]) {
  const db = database();
  let query = db
    .from("automation_notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("read_at", null);
  if (notificationIds?.length) {
    query = query.in("id", notificationIds.slice(0, 50));
  }
  const res = await query;
  dbError(res.error, "Unable to update notifications.");
  return { ok: true };
}

/**
 * Resolves and executes natural-language automation management commands directly from chat.
 */
export async function handleAutomationChatCommand(
  userId: string,
  command: AutomationChatCommand,
  signal: AbortSignal,
): Promise<{ introLine: string; cardPayload: Record<string, unknown> }> {
  const db = database();
  const listRes = await db
    .from("automations")
    .select(
      "id,user_id,name,description,instructions,template_id,status,trigger_type,schedule_config,timezone,event_conditions,target_ref,permissions,notifications,hooks,budget,next_run_at,last_run_at,last_status,total_runs,success_count,failure_count,consecutive_failures,created_at,updated_at",
    )
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(50);
  dbError(listRes.error, "Unable to load your automations.");
  const rows = (listRes.data ?? []) as AutomationRow[];

  if (command.type === "list") {
    const filtered = command.statusFilter
      ? rows.filter((r) => r.status === command.statusFilter)
      : rows;
    return {
      introLine:
        filtered.length === 0
          ? command.statusFilter
            ? `You have no ${command.statusFilter} automations right now.`
            : "You don't have any automations yet."
          : `Found **${filtered.length}** automation${filtered.length === 1 ? "" : "s"}${command.statusFilter ? ` (${command.statusFilter})` : ""}.`,
      cardPayload: {
        state: "list",
        name: command.statusFilter ? `${command.statusFilter} automations` : "Your Automations",
        items: filtered.slice(0, 12).map((r) => ({
          id: r.id,
          name: r.name,
          status: r.status,
          scheduleLabel: formatScheduleLabel(r.trigger_type, r.schedule_config as ScheduleConfig, r.timezone),
          lastStatus: r.last_status,
        })),
      },
    };
  }

  const q = command.query.toLowerCase();
  const exactMatches = rows.filter((r) => r.name.toLowerCase() === q);
  const partialMatches =
    exactMatches.length > 0
      ? exactMatches
      : rows.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            (r.template_id ?? "").toLowerCase().replace(/_/g, " ").includes(q) ||
            (r.event_conditions?.url ?? "").toLowerCase().includes(q) ||
            r.instructions.toLowerCase().includes(q),
        );

  if (partialMatches.length === 0) {
    return {
      introLine: `I couldn't find an automation matching **"${command.query}"**.`,
      cardPayload: {
        state: "error",
        name: command.query,
        error: "No matching automation found. Try \"list my automations\" to see available names.",
      },
    };
  }

  if (partialMatches.length > 1) {
    return {
      introLine: `Multiple automations matched **"${command.query}"**. Which one did you mean?`,
      cardPayload: {
        state: "list",
        name: `Matches for "${command.query}"`,
        items: partialMatches.slice(0, 8).map((r) => ({
          id: r.id,
          name: r.name,
          status: r.status,
          scheduleLabel: formatScheduleLabel(r.trigger_type, r.schedule_config as ScheduleConfig, r.timezone),
          lastStatus: r.last_status,
        })),
      },
    };
  }

  const target = partialMatches[0];
  const scheduleLabel = formatScheduleLabel(
    target.trigger_type,
    target.schedule_config as ScheduleConfig,
    target.timezone,
  );

  if (command.type === "pause") {
    const updated = await updateAutomation(userId, target.id, { status: "paused" });
    return {
      introLine: `Paused **${updated.automation.name}**.`,
      cardPayload: {
        state: "paused",
        id: updated.automation.id,
        name: updated.automation.name,
        status: "paused",
        scheduleLabel,
        timezone: updated.automation.timezone,
        requiresAi: Boolean(updated.automation.permissions?.allowAiInference),
      },
    };
  }

  if (command.type === "resume") {
    const updated = await updateAutomation(userId, target.id, { status: "active" });
    return {
      introLine: `Resumed **${updated.automation.name}**.`,
      cardPayload: {
        state: "resumed",
        id: updated.automation.id,
        name: updated.automation.name,
        status: "active",
        scheduleLabel,
        timezone: updated.automation.timezone,
        nextRunAt: updated.automation.next_run_at,
        requiresAi: Boolean(updated.automation.permissions?.allowAiInference),
      },
    };
  }

  if (command.type === "run_now") {
    const ran = await runAutomationNow(userId, target.id, {
      idempotencyKey: `chat:${target.id}:${crypto.randomUUID()}`,
      signal,
    });
    const runStatus = String(ran.status ?? ran.run?.status ?? "queued");
    return {
      introLine: `Executed **${target.name}** → **${runStatus}**.`,
      cardPayload: {
        state: "run_completed",
        id: target.id,
        runId: ran.run?.id ?? null,
        name: target.name,
        status: runStatus,
        scheduleLabel,
        outputSummary: ran.run?.output_summary ?? null,
        requiresAi: Boolean(target.permissions?.allowAiInference),
      },
    };
  }

  if (command.type === "cancel") {
    const activeRun = await db
      .from("automation_runs")
      .select("id,status")
      .eq("user_id", userId)
      .eq("automation_id", target.id)
      .in("status", ["queued", "running", "awaiting_approval", "paused"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!activeRun.data) {
      return {
        introLine: `**${target.name}** has no active or queued run to cancel.`,
        cardPayload: {
          state: "error",
          id: target.id,
          name: target.name,
          scheduleLabel,
          error: "No active, queued, or awaiting-approval run found.",
        },
      };
    }
    await controlAutomationRun(userId, activeRun.data.id, "cancel", signal);
    return {
      introLine: `Cancelled the active run for **${target.name}**.`,
      cardPayload: {
        state: "cancelled",
        id: target.id,
        runId: activeRun.data.id,
        name: target.name,
        status: "cancelled",
        scheduleLabel,
      },
    };
  }

  if (command.type === "delete") {
    // Always require explicit confirmation click before deleting.
    return {
      introLine: `Confirm deletion of **${target.name}** (this removes its history and notifications).`,
      cardPayload: {
        state: "confirm_delete",
        id: target.id,
        name: target.name,
        status: target.status,
        scheduleLabel,
        requiresAi: Boolean(target.permissions?.allowAiInference),
      },
    };
  }

  // edit / reschedule
  const mergedSchedule: ScheduleConfig = {
    ...(target.schedule_config as ScheduleConfig),
    ...(command.schedulePatch ?? {}),
  };
  const nextTrigger = command.triggerType ?? target.trigger_type;
  const patch: AutomationUpdateInput = {
    ...(command.triggerType ? { triggerType: nextTrigger } : {}),
    ...(command.schedulePatch ? { scheduleConfig: mergedSchedule } : {}),
    ...(command.url
      ? {
          eventConditions: { ...target.event_conditions, url: command.url },
          targetRef: { ...target.target_ref, url: command.url },
        }
      : {}),
  };
  const updated = await updateAutomation(userId, target.id, patch);
  const newLabel = formatScheduleLabel(
    updated.automation.trigger_type,
    updated.automation.schedule_config as ScheduleConfig,
    updated.automation.timezone,
  );
  return {
    introLine: `Updated **${updated.automation.name}** (${newLabel}).`,
    cardPayload: {
      state: "updated",
      id: updated.automation.id,
      name: updated.automation.name,
      status: updated.automation.status,
      scheduleLabel: newLabel,
      timezone: updated.automation.timezone,
      nextRunAt: updated.automation.next_run_at,
      targetUrl: updated.automation.event_conditions?.url ?? updated.automation.target_ref?.url ?? null,
      requiresAi: Boolean(updated.automation.permissions?.allowAiInference),
    },
  };
}

export { deriveWebhookSigningSecret };
