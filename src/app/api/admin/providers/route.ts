import { DEFAULT_WORKERS_AI_MODEL, ORIVELO_MODELS } from "@/lib/models";
import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { getBudgetConfig } from "@/server/admin/budget";
import { getPlatformSettings, invalidatePlatformCaches } from "@/server/admin/platform";
import { requireAdmin } from "@/server/admin/rbac";
import { validateBrowserUrl } from "@/server/browser-security";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { providerCapabilities } from "@/server/providers";
import { body, Problem, route } from "@/server/security";
import { encryptSecret, maskSecret } from "@/server/vault";
import { isWorkersAiAvailable, workersAiQuota } from "@/server/workers-ai";
import { z } from "zod";

export const dynamic = "force-dynamic";

const upsertProviderSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
  label: z.string().trim().min(1).max(120),
  providerType: z.enum([
    "cloudflare-workers-ai",
    "openai-compatible",
    "anthropic",
    "google",
    "custom",
  ]),
  baseUrl: z.string().trim().max(400).nullable().optional(),
  enabled: z.boolean().default(false),
  isFree: z.boolean().default(false),
  defaultModel: z.string().trim().max(200).nullable().optional(),
  routingPolicy: z.enum(["auto", "free_only", "manual", "disabled"]).default("free_only"),
  fallbackOrder: z.int().min(0).max(9999).default(100),
  credentialEnvKey: z.string().trim().max(100).nullable().optional(),
  secret: z.string().trim().max(500).optional(),
  clearSecret: z.boolean().optional(),
});

const patchSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("toggle_provider"),
    id: z.string().min(2).max(64),
    enabled: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("toggle_model"),
    id: z.string().min(2).max(200),
    enabled: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("upsert_model"),
    id: z.string().trim().min(2).max(200),
    providerId: z.string().trim().min(2).max(64),
    label: z.string().trim().min(1).max(160),
    isFree: z.boolean(),
    contextLimit: z.int().min(0).max(10_000_000).default(0),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    action: z.literal("update_routing"),
    autoRoutingEnabled: z.boolean(),
    defaultModelId: z.string().trim().max(200).nullable(),
    fallbackPolicy: z.enum(["free_only", "strict_primary", "disabled"]),
  }),
]);

export const GET = route(async (req) => {
  await requireAdmin(req, "providers:read");
  const db = database();

  const [
    workersAiBound,
    providersRes,
    modelsRes,
    routeMetricsRes,
    usageByModelRes,
    budgetCfg,
    platformSettings,
  ] = await Promise.all([
    isWorkersAiAvailable(),
    db
      .from("admin_provider_registry")
      .select(
        "id,label,provider_type,base_url,enabled,is_free,paid_enabled,default_model,routing_policy,fallback_order,credential_env_key,masked_secret,health_status,last_checked_at,last_error,capabilities_json,updated_at",
      )
      .order("fallback_order", { ascending: true }),
    db
      .from("admin_models")
      .select("*")
      .order("provider_id", { ascending: true }),
    db
      .from("orivelo_route_metrics")
      .select("*")
      .order("attempts", { ascending: false })
      .limit(100),
    db.rpc("admin_usage_breakdown", { p_days: 30 }),
    getBudgetConfig(),
    getPlatformSettings(),
  ]);

  const migrationPending = Boolean(
    providersRes.error && isMissingRelationError(providersRes.error),
  );
  const builtInProviders = providerCapabilities({ workersAiConfigured: workersAiBound });
  const quotaSnap = workersAiQuota.snapshot({ freeOnly: true });

  return {
    migrationPending,
    paidInferenceAllowed:
      budgetCfg.paidInferenceEnabled && !budgetCfg.emergencyKillSwitch,
    emergencyKillSwitch: budgetCfg.emergencyKillSwitch,
    routing: {
      autoRoutingEnabled: platformSettings.autoRoutingEnabled,
      defaultModelId: platformSettings.defaultModelId ?? DEFAULT_WORKERS_AI_MODEL,
      fallbackPolicy: platformSettings.fallbackPolicy,
    },
    builtInProviders: builtInProviders.map((p) => ({
      ...p,
      freeOnly: true,
      quota: quotaSnap,
    })),
    builtInModels: ORIVELO_MODELS,
    customProviders: !providersRes.error && Array.isArray(providersRes.data) ? providersRes.data : [],
    customModels: !modelsRes.error && Array.isArray(modelsRes.data) ? modelsRes.data : [],
    routeMetrics: !routeMetricsRes.error && Array.isArray(routeMetricsRes.data)
      ? routeMetricsRes.data
      : [],
    usageByModel:
      !usageByModelRes.error &&
      usageByModelRes.data &&
      typeof usageByModelRes.data === "object"
        ? ((usageByModelRes.data as { byModel?: unknown[] }).byModel ?? [])
        : [],
  };
});

const FORBIDDEN_CREDENTIAL_ENV_RE =
  /^(?:SUPABASE_|ORIVELO_VAULT_|ORIVELO_ADMIN_|FORGE_ADMIN_|DATABASE_URL|POSTGRES_|CLOUDFLARE_|NODE_|AWS_|NEXT_PUBLIC_)/i;

export const POST = route(async (req) => {
  const ctx = await requireAdmin(req, "providers:write", {
    requireRecentAuth: true,
    maxAuthAgeSeconds: 900,
  });
  const payload = await body(req, upsertProviderSchema, 8192);
  const db = database();

  if (payload.credentialEnvKey && FORBIDDEN_CREDENTIAL_ENV_RE.test(payload.credentialEnvKey)) {
    throw new Problem(403, "Disallowed credential environment variable reference.", {
      code: "invalid_env_ref",
    });
  }

  if (payload.baseUrl) {
    const check = validateBrowserUrl(payload.baseUrl);
    if (!check.ok) throw new Problem(403, `Blocked provider endpoint: ${check.reason}`);
  }

  let encryptedSecret: string | undefined;
  let maskedSecret: string | undefined;
  if (payload.secret) {
    encryptedSecret = await encryptSecret(payload.secret, {
      userId: "platform",
      purpose: "plugin_auth",
      recordId: `provider:${payload.id}`,
    });
    maskedSecret = maskSecret(payload.secret) ?? "••••";
  }

  const upsertRow: Record<string, unknown> = {
    id: payload.id,
    label: payload.label,
    provider_type: payload.providerType,
    base_url: payload.baseUrl ?? null,
    enabled: payload.enabled,
    is_free: payload.isFree,
    // Paid inference is ALWAYS kept disabled on creation/update here; only Super Admin Billing controls permit it.
    paid_enabled: false,
    default_model: payload.defaultModel ?? null,
    routing_policy: payload.routingPolicy,
    fallback_order: payload.fallbackOrder,
    credential_env_key: payload.credentialEnvKey ?? null,
    health_status: payload.secret || payload.credentialEnvKey ? "unknown" : "unconfigured",
    updated_at: new Date().toISOString(),
  };
  if (payload.clearSecret) {
    upsertRow.encrypted_secret = null;
    upsertRow.masked_secret = null;
  } else if (encryptedSecret) {
    upsertRow.encrypted_secret = encryptedSecret;
    upsertRow.masked_secret = maskedSecret;
  }

  await writeMandatoryAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "provider.upsert",
    targetType: "provider",
    targetId: payload.id,
    severity: "warn",
    metadata: {
      providerType: payload.providerType,
      enabled: payload.enabled,
      isFree: payload.isFree,
      secretUpdated: Boolean(payload.secret),
      secretCleared: Boolean(payload.clearSecret),
    },
    requestId: ctx.requestId,
  });

  const { error } = await db
    .from("admin_provider_registry")
    .upsert(upsertRow, { onConflict: "id" });
  if (error) throw new Problem(503, "Unable to save provider. Apply latest admin migration.");
  return { ok: true, id: payload.id, maskedSecret: maskedSecret ?? null };
});

export const PATCH = route(async (req) => {
  const ctx = await requireAdmin(req, "providers:write");
  const payload = await body(req, patchSchema, 4096);
  const db = database();
  const nowIso = new Date().toISOString();

  if (payload.action === "toggle_provider") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: payload.enabled ? "provider.enable" : "provider.disable",
      targetType: "provider",
      targetId: payload.id,
      severity: "warn",
      requestId: ctx.requestId,
    });
    const { error } = await db
      .from("admin_provider_registry")
      .update({ enabled: payload.enabled, updated_at: nowIso })
      .eq("id", payload.id);
    if (error) throw new Problem(503, "Unable to update provider state.");
    return { ok: true };
  }

  if (payload.action === "toggle_model") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: payload.enabled ? "model.enable" : "model.disable",
      targetType: "model",
      targetId: payload.id,
      severity: "info",
      requestId: ctx.requestId,
    });
    const { error } = await db
      .from("admin_models")
      .update({
        enabled: payload.enabled,
        status: payload.enabled ? "available" : "disabled",
        updated_at: nowIso,
      })
      .eq("id", payload.id);
    if (error) throw new Problem(503, "Unable to update model state.");
    return { ok: true };
  }

  if (payload.action === "upsert_model") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "model.upsert",
      targetType: "model",
      targetId: payload.id,
      severity: "info",
      metadata: { providerId: payload.providerId, isFree: payload.isFree },
      requestId: ctx.requestId,
    });
    const { error } = await db.from("admin_models").upsert(
      {
        id: payload.id,
        provider_id: payload.providerId,
        label: payload.label,
        is_free: payload.isFree,
        context_limit: payload.contextLimit,
        enabled: payload.enabled,
        status: payload.enabled ? "available" : "disabled",
        updated_at: nowIso,
      },
      { onConflict: "id" },
    );
    if (error) throw new Problem(503, "Unable to save model descriptor.");
    return { ok: true };
  }

  if (payload.action === "update_routing") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "routing.update",
      targetType: "platform_settings",
      targetId: "singleton",
      severity: "warn",
      metadata: {
        autoRoutingEnabled: payload.autoRoutingEnabled,
        defaultModelId: payload.defaultModelId,
        fallbackPolicy: payload.fallbackPolicy,
      },
      requestId: ctx.requestId,
    });
    const { error } = await db
      .from("admin_platform_settings")
      .update({
        auto_routing_enabled: payload.autoRoutingEnabled,
        default_model_id: payload.defaultModelId,
        fallback_policy: payload.fallbackPolicy,
        updated_by: ctx.userId,
        updated_at: nowIso,
      })
      .eq("singleton", true);
    if (error) throw new Problem(503, "Unable to update routing policy.");
    invalidatePlatformCaches();
    return { ok: true };
  }

  throw new Problem(400, "Invalid provider action.");
});
