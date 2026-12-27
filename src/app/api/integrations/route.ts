import { NextResponse } from "next/server";
import { globalRuntimeSessions } from "@/lib/engine/session-manager";
import { discoverModels } from "@/server/model-registry";
import { isFreeOnlyMode, providerCapabilities } from "@/server/providers";
import { DEFAULT_KADO_MODEL, DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import {
  checkAccountWideWorkersAiQuota,
  isWorkersAiAvailable,
  workersAiQuota,
} from "@/server/workers-ai";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const check = new URL(req.url).searchParams.get("check") === "1";
  const workersAiConfigured = await isWorkersAiAvailable();
  const providers = providerCapabilities({ workersAiConfigured });
  const active = providers.find((p) => p.configured);
  const kadoConfigured = Boolean(process.env.KADO_API_KEY?.trim());
  const freeOnly = isFreeOnlyMode();
  const isolateQuota = workersAiQuota.snapshot({ freeOnly });
  const accountQuota =
    check && workersAiConfigured
      ? await checkAccountWideWorkersAiQuota(Date.now(), freeOnly)
      : null;

  let discoverySource: string | null = null;
  let availableModelCount = 0;

  if (check) {
    const result = await discoverModels(freeOnly, req.signal);
    discoverySource = result.source;
    availableModelCount = result.models.filter(
      (m) => m.status === "available",
    ).length;
  }

  return NextResponse.json(
    {
      agentEngine: {
        id: "orivelo",
        label: "Orivelo Agent Engine",
        status: "active",
        sessions: globalRuntimeSessions.health(),
        tools: [
          "write_file",
          "patch_file",
          "delete_file",
          "read_file",
          "list_files",
          "exec",
          "install_deps",
          "run_tests",
          "start_dev_server",
          "preview_url",
        ],
        note: "Custom Orivelo Agent Engine with structured-action validation, adaptive output budgets, and browser-native Linux Engine integration.",
      },
      workersAi: {
        configured: workersAiConfigured,
        binding: "AI",
        model: DEFAULT_WORKERS_AI_MODEL,
        freeOnly,
        requiresExternalKey: false,
        quota: isolateQuota,
        accountQuota,
        checks: {
          binding: workersAiConfigured ? "bound" : "unavailable-outside-cf",
          catalog: check ? discoverySource ?? "unconfigured" : "not-run",
          nativeToolCalling: "supported",
          structuredActions: "supported",
          streaming: workersAiConfigured ? "supported-not-run" : "unavailable-outside-cf",
          freeTierGuard: accountQuota
            ? accountQuota.verified
              ? accountQuota.remainingNeurons > 0
                ? "verified-account-wide"
                : "daily-limit-reached"
              : "unverified-fail-closed"
            : isolateQuota.exhausted
              ? "daily-limit-reached"
              : "enforced-fail-closed",
        },
      },
      kado: {
        configured: kadoConfigured,
        keyStatus: kadoConfigured ? "configured-server" : "missing",
        activeProvider: active?.id ?? "none",
        freeOnly,
        defaultModel:
          active?.id === "cloudflare-workers-ai"
            ? DEFAULT_WORKERS_AI_MODEL
            : kadoConfigured
              ? DEFAULT_KADO_MODEL
              : null,
        source: discoverySource,
        availableModelCount: check ? availableModelCount : null,
        checks: {
          apiKey: kadoConfigured ? "configured" : "missing",
          catalog: check ? discoverySource ?? "unconfigured" : "not-run",
          nativeToolCalling: "structured-action-protocol",
          authenticatedInference: kadoConfigured
            ? "ready-not-run"
            : "unverified-no-key",
          streaming: kadoConfigured
            ? "supported-not-run"
            : "unverified-no-key",
          sandboxExecution: "ready",
        },
      },
      linux: {
        provider: "orivelo-linux",
        mode: "browser-wasm",
        persistence: "opfs-chunked",
      },
    },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      },
    },
  );
}
