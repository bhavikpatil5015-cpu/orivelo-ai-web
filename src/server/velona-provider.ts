import {
  getBudgetConfig,
  isPaidInferencePermitted,
  reserveBudgetInr,
  settleBudgetInr,
} from "./admin/budget.ts";
import {
  VelonaAdapter,
  velonaConfig,
  ProviderUnavailable,
  VELONA_AUTO,
  VELONA_PREFIX,
  type PaidModel,
} from "./velona-adapter.ts";
import { Problem } from "./security.ts";
import { rankEligibleModels, type PromptClassification } from "../lib/route-engine.ts";

let cached: { until: number; models: PaidModel[] } | null = null;
let inflight: Promise<PaidModel[]> | null = null;

export function isVelonaSelection(model: string | undefined): boolean {
  return Boolean(model?.startsWith(VELONA_PREFIX));
}

async function assertAdminPaidAuthorization(): Promise<void> {
  // Authoritative fail-closed check against Admin Dashboard budget controls & emergency kill switch.
  const budgetCfg = await getBudgetConfig({ failClosed: true });
  if (budgetCfg.emergencyKillSwitch) {
    throw new ProviderUnavailable("Emergency paid-inference kill switch is active.");
  }
  if (!isPaidInferencePermitted(budgetCfg) || budgetCfg.monthlyLimitInr <= 0) {
    throw new ProviderUnavailable("Paid inference is disabled by administrator policy.");
  }
}

function adapter(userId?: string, requestId?: string, operationKey?: string) {
  const config = velonaConfig();
  if (!config) throw new ProviderUnavailable("Velona paid inference disabled or not fully configured.");
  return new VelonaAdapter(
    config,
    async (paise, cap, meta) => {
      try {
        // 1. Authoritative global/user INR budget & kill-switch reservation (advisory-locked).
        // Stable operation-level idempotency key prevents duplicate charged dispatches on retry.
        const amountInr = Math.max(0.01, Math.round(paise) / 100);
        const idempotencyKey = operationKey
          ? `velona:${operationKey}`.slice(0, 160)
          : `velona:${requestId || crypto.randomUUID()}:${crypto.randomUUID().slice(0, 8)}`.slice(0, 160);
        const ledgerRes = await reserveBudgetInr({
          idempotencyKey,
          userId: userId ?? null,
          requestId: requestId ?? null,
          providerId: "velona",
          modelId: meta?.modelId ?? "velona:unknown",
          amountInr,
          inputTokens: meta?.estimatedInput ?? null,
          outputTokens: meta?.estimatedOutput ?? null,
          source: "estimated",
        });
        if (ledgerRes.duplicate) {
          // A replay must never dispatch a second charged request for an existing reservation.
          return { ok: false, reason: "duplicate_reservation" };
        }
        if (!ledgerRes.ok || !ledgerRes.id) {
          return { ok: false, reason: ledgerRes.reason ?? "budget_denied" };
        }

        // 2. Secondary env-ceiling guard via daily paise cap (belt-and-suspenders).
        const { database } = await import("./database.ts");
        const { data, error } = await database().rpc("reserve_velona_paise", {
          p_paise: paise,
          p_cap: cap,
        });
        if (error || data !== true) {
          // Release ledger reservation since env cap blocked execution before dispatch.
          await settleBudgetInr({
            ledgerId: ledgerRes.id,
            nextState: "released",
            actualAmountInr: 0,
            source: "estimated",
          }).catch(() => {});
          return { ok: false, reason: "daily_paise_cap_exceeded" };
        }

        return { ok: true, ledgerId: ledgerRes.id };
      } catch {
        return { ok: false, reason: "budget_unavailable" };
      }
    },
    fetch,
    async (params) => {
      const actualInr =
        typeof params.actualPaise === "number" && Number.isFinite(params.actualPaise)
          ? Math.max(0, params.actualPaise / 100)
          : null;
      return settleBudgetInr({
        ledgerId: params.ledgerId,
        nextState: params.nextState,
        actualAmountInr: actualInr,
        inputTokens: params.inputTokens ?? null,
        outputTokens: params.outputTokens ?? null,
        source: params.source,
      });
    },
  );
}

export async function velonaModels(signal: AbortSignal): Promise<PaidModel[]> {
  if (!velonaConfig()) return [];
  // Do not advertise paid models while emergency kill switch is active or admin disabled paid inference.
  try {
    await assertAdminPaidAuthorization();
  } catch {
    return [];
  }
  signal.throwIfAborted();
  if (cached && cached.until > Date.now()) return cached.models;
  if (!inflight) {
    inflight = adapter()
      .discover(AbortSignal.timeout(12000))
      .then((models) => {
        cached = { models, until: Date.now() + 60000 };
        return models;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export async function selectVelonaModel(
  requested: string,
  classification: PromptClassification,
  signal: AbortSignal,
  requireTools: boolean,
): Promise<PaidModel> {
  if (!velonaConfig()) throw new Problem(403, "Velona paid inference is disabled.");
  try {
    await assertAdminPaidAuthorization();
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(
      403,
      err instanceof Error ? err.message : "Paid inference is disabled by administrator policy.",
      { code: "paid_inference_disabled" },
    );
  }
  let models: PaidModel[];
  try {
    models = await velonaModels(signal);
  } catch {
    throw new Problem(503, "Velona catalog unavailable.");
  }
  const candidates = models.filter(
    (m) =>
      (!requireTools || m.capabilities.tools) &&
      (requested === VELONA_AUTO || m.id === requested),
  );
  const { ranked } = rankEligibleModels(candidates, classification, { freeOnly: false });
  const selected = candidates.find((m) => m.id === ranked[0]?.model.id);
  if (!selected) throw new Problem(400, "No compatible Velona model for this request.");
  return selected;
}

export async function completeVelona(
  modelId: string,
  messages: Parameters<VelonaAdapter["complete"]>[1],
  signal: AbortSignal,
  delta: Parameters<VelonaAdapter["complete"]>[3],
  options?: Parameters<VelonaAdapter["complete"]>[4],
  context?: { userId?: string; requestId?: string; operationKey?: string },
) {
  await assertAdminPaidAuthorization();
  let models: PaidModel[];
  try {
    models = await velonaModels(signal);
  } catch {
    throw new ProviderUnavailable("Velona catalog unavailable.");
  }
  const model = models.find((m) => m.id === modelId);
  if (!model) throw new ProviderUnavailable("Velona model unavailable.");
  return adapter(context?.userId, context?.requestId, context?.operationKey).complete(
    model,
    messages,
    signal,
    delta,
    options,
  );
}
