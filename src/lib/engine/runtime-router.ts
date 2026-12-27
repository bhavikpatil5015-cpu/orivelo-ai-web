/**
 * Orivelo AI — Phase 2.7.2 Unified Runtime Router
 *
 * Selects the single lightest, compatible execution runtime for any task:
 * - `"static"`       -> lightweight browser HTML/CSS/JS preview (zero VM boot)
 * - `"webcontainer"` -> browser-native Node.js / React / Vite / TS runtime
 *                       (strictly gated by feature flag + COOP/COEP + browser
 *                        compatibility + no native Linux dependencies)
 * - `"linux"`        -> existing v86 Alpine Linux runtime (Python, GCC/C/C++,
 *                       shell commands, native deps, or safe fallback)
 *
 * Never boots multiple runtimes unnecessarily. Never pretends incompatible
 * runtimes are interchangeable — always returns explicit reasons & fallback notes.
 */

import {
  analyzeProjectDependencies,
  type DependencyAnalysis,
  type ProjectFileInput,
} from "../linux-engine/dependency-detector.ts";
import {
  detectWebContainerIncompatibilities,
  detectWebContainerSupport,
  type WebContainerSupportReport,
} from "../webcontainer/config.ts";

export type UnifiedRuntimeKind = "static" | "webcontainer" | "linux";

export interface UnifiedRuntimeRouteDecision {
  runtime: UnifiedRuntimeKind;
  preferredRuntime: UnifiedRuntimeKind;
  fallbackApplied: boolean;
  fallbackReason: string | null;
  analysis: DependencyAnalysis;
  webContainerSupport: WebContainerSupportReport;
  requiresBoot: boolean;
  reasons: string[];
  warnings: string[];
}

export function selectUnifiedRuntime(input: {
  prompt?: string;
  files?: ReadonlyArray<ProjectFileInput>;
  alreadyInstalledAlpine?: ReadonlySet<string>;
  webContainerSupport?: WebContainerSupportReport;
}): UnifiedRuntimeRouteDecision {
  const files = input.files ?? [];
  const prompt = input.prompt ?? "";
  const analysis = analyzeProjectDependencies({
    prompt,
    files,
    alreadyInstalledAlpine: input.alreadyInstalledAlpine,
  });
  const webContainerSupport = input.webContainerSupport ?? detectWebContainerSupport();
  const wcCompat = detectWebContainerIncompatibilities(files, prompt);

  const reasons = [...analysis.reasons];
  const warnings = [...wcCompat.warnings];

  const isNodeFamily =
    analysis.projectKind === "node" ||
    analysis.projectKind === "react" ||
    analysis.projectKind === "vite" ||
    analysis.projectKind === "nextjs";

  // 1. Static HTML/CSS/JS or simple JS with zero Node/Linux dependency -> static runtime
  if (
    !analysis.needsLinux &&
    !isNodeFamily &&
    (analysis.recommendedRuntime === "lightweight-preview" ||
      analysis.recommendedRuntime === "lightweight-js")
  ) {
    return {
      runtime: "static",
      preferredRuntime: "static",
      fallbackApplied: false,
      fallbackReason: null,
      analysis,
      webContainerSupport,
      requiresBoot: false,
      reasons,
      warnings,
    };
  }

  // 2. Python, C/C++, mixed ecosystems, or explicit shell workloads -> Linux (v86 Alpine)
  if (!isNodeFamily || analysis.projectKind === "mixed") {
    reasons.push("Routing to Orivelo Linux (v86 Alpine) for native/system toolchain support.");
    return {
      runtime: "linux",
      preferredRuntime: "linux",
      fallbackApplied: false,
      fallbackReason: null,
      analysis,
      webContainerSupport,
      requiresBoot: true,
      reasons,
      warnings,
    };
  }

  // 3. Node.js / React / Vite / Next.js -> prefer WebContainer when supported & compatible
  if (!wcCompat.compatible) {
    const blockerText = wcCompat.blockers.join(" ");
    reasons.push(`WebContainer incompatible: ${blockerText} Using Orivelo Linux instead.`);
    return {
      runtime: "linux",
      preferredRuntime: "webcontainer",
      fallbackApplied: true,
      fallbackReason: blockerText,
      analysis,
      webContainerSupport,
      requiresBoot: true,
      reasons,
      warnings,
    };
  }

  if (webContainerSupport.supported) {
    reasons.push(
      webContainerSupport.evaluationMode
        ? "Routing Node/React/Vite project to WebContainer (evaluation mode — commercial production use requires a StackBlitz license)."
        : "Routing Node/React/Vite project to WebContainer runtime.",
    );
    if (webContainerSupport.lowMemoryRisk) {
      warnings.push(
        "Mobile/low-memory browser detected: keep dependencies minimal to avoid WebContainer OOM tab reloads.",
      );
    }
    return {
      runtime: "webcontainer",
      preferredRuntime: "webcontainer",
      fallbackApplied: false,
      fallbackReason: null,
      analysis,
      webContainerSupport,
      requiresBoot: true,
      reasons,
      warnings,
    };
  }

  const fallbackReason =
    webContainerSupport.reason ??
    "WebContainer is unavailable in this browser environment.";
  reasons.push(`WebContainer unavailable (${fallbackReason}). Falling back safely to Orivelo Linux.`);
  if (analysis.projectKind === "nextjs") {
    warnings.push(
      "Next.js dev servers inside v86 Alpine Linux have high RAM overhead on mobile browsers.",
    );
  }
  return {
    runtime: "linux",
    preferredRuntime: "webcontainer",
    fallbackApplied: true,
    fallbackReason,
    analysis,
    webContainerSupport,
    requiresBoot: true,
    reasons,
    warnings,
  };
}
