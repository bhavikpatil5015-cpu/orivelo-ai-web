/**
 * Orivelo Linux Engine — Phase 2.5 Adaptive Runtime Selector & Scheduler
 *
 * Picks the lightest compatible execution environment for each task, reuses
 * warm runtime sessions, prewarms assets concurrently with AI planning when
 * safe, and enforces memory-aware scheduling on Android Chrome browsers.
 */

import { detectLinuxCapabilities, readJsMemoryPressure } from "./capabilities.ts";
import {
  analyzeProjectDependencies,
  type AdaptiveRuntimeTarget,
  type DependencyAnalysis,
  type ProjectFileInput,
} from "./dependency-detector.ts";
import type { LinuxCapabilities, LinuxRuntimeSnapshot } from "./types.ts";

export interface RuntimeScheduleDecision {
  target: AdaptiveRuntimeTarget;
  analysis: DependencyAnalysis;
  reuseExistingSession: boolean;
  shouldBootLinux: boolean;
  shouldPrewarmAssets: boolean;
  recommendedMemoryMb: number;
  memoryPressure: "normal" | "moderate" | "critical" | "unknown";
  maxConcurrentDownloads: number;
  checkpointYieldMs: number;
  installBudgetBytes: number;
  reasons: string[];
}

export interface AdaptiveRuntimeTelemetry {
  analysisMs: number;
  prewarmMs: number | null;
  bootMs: number | null;
  warmStart: boolean;
  target: AdaptiveRuntimeTarget;
  cacheHits: number;
  cacheMisses: number;
  installedPackages: number;
  reusedPackages: number;
  lastCheckpointMs: number | null;
  lastCheckpointReusedChunks: number;
  lastRestoreMs: number | null;
}

/**
 * Decides the optimal runtime target, session reuse strategy, and Android
 * memory-aware resource limits for a given prompt and project snapshot.
 */
export function selectAdaptiveRuntime(input: {
  prompt?: string;
  files?: ReadonlyArray<ProjectFileInput>;
  alreadyInstalledAlpine?: ReadonlySet<string>;
  existingSnapshot?: Pick<LinuxRuntimeSnapshot, "state" | "metrics"> | null;
  capabilities?: LinuxCapabilities;
  memoryPressureOverride?: "normal" | "moderate" | "critical" | "unknown";
}): RuntimeScheduleDecision {
  const caps = input.capabilities ?? detectLinuxCapabilities();
  const analysis = analyzeProjectDependencies({
    prompt: input.prompt,
    files: input.files,
    alreadyInstalledAlpine: input.alreadyInstalledAlpine,
  });

  const livePressure =
    input.memoryPressureOverride ?? readJsMemoryPressure().level;

  const existingState = input.existingSnapshot?.state;
  const reuseExistingSession =
    existingState === "ready" || existingState === "running";

  const isLowMemory =
    livePressure === "critical" ||
    (caps.isMobile && (caps.deviceMemoryGb ?? 4) <= 4);

  const isConstrained = isLowMemory || livePressure === "moderate";

  // Keep memory footprint tightly bounded on Android / low-memory devices.
  const recommendedMemoryMb = isLowMemory
    ? Math.min(caps.recommendedMemoryMb, 48)
    : caps.recommendedMemoryMb;

  const maxConcurrentDownloads = isLowMemory ? 1 : isConstrained ? 2 : 4;
  const checkpointYieldMs = isLowMemory ? 16 : isConstrained ? 8 : 0;
  const installBudgetBytes = isLowMemory
    ? 32 * 1024 * 1024
    : isConstrained
      ? 64 * 1024 * 1024
      : 96 * 1024 * 1024;

  const reasons = [...analysis.reasons];
  if (reuseExistingSession) {
    reasons.push("Reusing warm active Linux session to avoid restart overhead.");
  }
  if (isLowMemory) {
    reasons.push(
      `Low-memory Android scheduling active (RAM cap ${recommendedMemoryMb} MB, concurrency ${maxConcurrentDownloads}).`,
    );
  }

  // Only boot Linux when genuinely required and not already warm.
  const shouldBootLinux = analysis.needsLinux && !reuseExistingSession;

  // Prewarm asset probe concurrently with AI planning when Linux is needed
  // and memory is not critically pressured.
  const shouldPrewarmAssets =
    analysis.needsLinux && !reuseExistingSession && livePressure !== "critical";

  return {
    target: analysis.recommendedRuntime,
    analysis,
    reuseExistingSession,
    shouldBootLinux,
    shouldPrewarmAssets,
    recommendedMemoryMb,
    memoryPressure: livePressure,
    maxConcurrentDownloads,
    checkpointYieldMs,
    installBudgetBytes,
    reasons,
  };
}

/**
 * Yields control back to the browser event loop briefly so heavy chunking,
 * hashing, or dependency preparation never freezes Android UI rendering.
 */
export async function yieldToEventLoop(delayMs = 0): Promise<void> {
  if (delayMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export function createAdaptiveTelemetry(
  target: AdaptiveRuntimeTarget,
  analysisMs: number,
): AdaptiveRuntimeTelemetry {
  return {
    analysisMs,
    prewarmMs: null,
    bootMs: null,
    warmStart: false,
    target,
    cacheHits: 0,
    cacheMisses: 0,
    installedPackages: 0,
    reusedPackages: 0,
    lastCheckpointMs: null,
    lastCheckpointReusedChunks: 0,
    lastRestoreMs: null,
  };
}
