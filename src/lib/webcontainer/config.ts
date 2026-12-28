/**
 * Orivelo AI — WebContainer Configuration, Licensing & Compatibility Gate
 *
 * `@webcontainer/api` (StackBlitz) is proprietary software:
 * - Free for prototyping, internal evaluation, and proof-of-concept (POC) work.
 * - Requires a paid custom Enterprise/Commercial license for production,
 *   commercial, or customer-facing usage (https://webcontainers.io).
 *
 * Commercial usage is NOT activated by default in Orivelo AI. The runtime is
 * strictly gated behind `NEXT_PUBLIC_ORIVELO_WEBCONTAINER_ENABLED === "1"` AND
 * browser cross-origin isolation (`globalThis.crossOriginIsolated === true`).
 */

import type { ProjectFileInput } from "../linux-engine/dependency-detector.ts";

export const WEBCONTAINER_LICENSE_INFO = {
  packageName: "@webcontainer/api",
  version: "1.6.4",
  vendor: "StackBlitz",
  licenseType: "Proprietary (Commercial license required for production)",
  freeUse: "Prototyping, evaluation, and proof-of-concept (POC) only",
  commercialUse: "Requires a paid custom Enterprise/Commercial license from StackBlitz",
  documentationUrl: "https://webcontainers.io/guides/introduction",
  activatedByDefault: false,
} as const;

/**
 * Known npm packages and native toolchains that cannot reliably run inside
 * browser-native WebContainer (require native C/C++ addons, OS kernels, or
 * headless native binaries).
 */
export const WEBCONTAINER_INCOMPATIBLE_DEPS = new Set([
  "node-gyp",
  "sharp",
  "canvas",
  "sqlite3",
  "better-sqlite3",
  "bcrypt",
  "argon2",
  "puppeteer",
  "playwright",
  "playwright-core",
  "cypress",
  "selenium-webdriver",
  "esbuild-wasm",
  "re2",
  "libpq",
  "pg-native",
  "ffi-napi",
  "ref-napi",
  "robotjs",
  "serialport",
  "usb",
  "electron",
  "tauri",
  "dockerode",
]);

export interface WebContainerSupportReport {
  featureEnabled: boolean;
  evaluationMode: boolean;
  supported: boolean;
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  serviceWorker: boolean;
  webAssembly: boolean;
  isAndroid: boolean;
  isMobile: boolean;
  isSafari: boolean;
  deviceMemoryGb: number | null;
  lowMemoryRisk: boolean;
  coepMode: "credentialless" | "require-corp" | "none";
  reason: string | null;
}

export function isWebContainerFeatureEnabled(env?: Record<string, string | undefined>): boolean {
  const source = env ?? (typeof process !== "undefined" ? process.env : {});
  return (env ? source.NEXT_PUBLIC_ORIVELO_WEBCONTAINER_ENABLED :
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_ORIVELO_WEBCONTAINER_ENABLED : undefined) === "1";
}

export function isWebContainerCommercialApproved(env?: Record<string, string | undefined>): boolean {
  const source = env ?? (typeof process !== "undefined" ? process.env : {});
  return source.NEXT_PUBLIC_ORIVELO_WEBCONTAINER_LICENSE === "commercial-approved";
}

interface NavigatorCompat {
  userAgent?: string;
  deviceMemory?: number;
  serviceWorker?: unknown;
}

export function detectWebContainerSupport(overrides?: {
  featureEnabled?: boolean;
  crossOriginIsolated?: boolean;
  sharedArrayBuffer?: boolean;
  serviceWorker?: boolean;
  webAssembly?: boolean;
  userAgent?: string;
  deviceMemoryGb?: number | null;
  coepMode?: "credentialless" | "require-corp" | "none";
}): WebContainerSupportReport {
  const featureEnabled = overrides?.featureEnabled ?? isWebContainerFeatureEnabled();
  const evaluationMode = featureEnabled && !isWebContainerCommercialApproved();
  const nav =
    typeof navigator !== "undefined" ? (navigator as NavigatorCompat) : undefined;
  const ua = overrides?.userAgent ?? nav?.userAgent ?? "";
  const isAndroid = /Android/i.test(ua);
  const isMobile =
    isAndroid || /iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|CriOS|FxiOS/i.test(ua);
  const deviceMemoryGb =
    overrides?.deviceMemoryGb !== undefined
      ? overrides.deviceMemoryGb
      : typeof nav?.deviceMemory === "number" && Number.isFinite(nav.deviceMemory)
        ? nav.deviceMemory
        : null;

  const webAssembly =
    overrides?.webAssembly ??
    (typeof WebAssembly === "object" &&
      typeof WebAssembly.compile === "function" &&
      typeof WebAssembly.instantiate === "function");
  const sharedArrayBuffer =
    overrides?.sharedArrayBuffer ?? typeof SharedArrayBuffer !== "undefined";
  const crossOriginIsolated =
    overrides?.crossOriginIsolated ??
    (typeof globalThis !== "undefined" &&
      Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated));
  const serviceWorker =
    overrides?.serviceWorker ?? Boolean(nav && "serviceWorker" in nav && nav.serviceWorker);
  const coepMode = overrides?.coepMode ?? "credentialless";

  // On Android <= 4GB RAM, WebContainer Node + Vite dev servers carry high OOM risk.
  const lowMemoryRisk = isMobile && (deviceMemoryGb === null || deviceMemoryGb <= 4);

  let reason: string | null = null;
  if (!featureEnabled) {
    reason =
      "WebContainer is disabled (evaluation feature flag off; commercial production use requires a StackBlitz license).";
  } else if (!webAssembly) {
    reason = "WebAssembly is unavailable in this browser.";
  } else if (!crossOriginIsolated || !sharedArrayBuffer) {
    reason =
      "Cross-origin isolation (COOP: same-origin + COEP: credentialless) is not active on this page. Keeping default headers protects Google Drive popup auth.";
  } else if (!serviceWorker) {
    reason = "Service Workers are unavailable (required for WebContainer preview routing).";
  } else if (isSafari && coepMode === "credentialless") {
    reason =
      "Safari does not support COEP: credentialless; WebContainer requires require-corp or a Chromium/Firefox browser.";
  } else if (isAndroid && deviceMemoryGb !== null && deviceMemoryGb <= 2) {
    reason = `Android device reports ${deviceMemoryGb} GB RAM; WebContainer is skipped to avoid browser tab OOM crashes.`;
  }

  return {
    featureEnabled,
    evaluationMode,
    supported: reason === null,
    crossOriginIsolated,
    sharedArrayBuffer,
    serviceWorker,
    webAssembly,
    isAndroid,
    isMobile,
    isSafari,
    deviceMemoryGb,
    lowMemoryRisk,
    coepMode,
    reason,
  };
}

export interface WebContainerCompatibilityResult {
  compatible: boolean;
  blockers: string[];
  warnings: string[];
  unsupportedDeps: string[];
}

/**
 * Checks project manifests and source files for native Node addons or non-Node
 * toolchains that WebContainer cannot execute.
 */
export function detectWebContainerIncompatibilities(
  files: ReadonlyArray<ProjectFileInput>,
  prompt = "",
): WebContainerCompatibilityResult {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const unsupportedDeps: string[] = [];

  for (const file of files) {
    const lower = file.path.toLowerCase();
    if (lower === "package.json") {
      try {
        const pkg = JSON.parse(file.content) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        const allNames = Object.keys({
          ...(pkg.dependencies ?? {}),
          ...(pkg.devDependencies ?? {}),
          ...(pkg.optionalDependencies ?? {}),
        });
        for (const dep of allNames) {
          if (WEBCONTAINER_INCOMPATIBLE_DEPS.has(dep.toLowerCase())) {
            unsupportedDeps.push(dep);
          }
        }
      } catch {
        warnings.push("package.json could not be parsed for native dependency inspection.");
      }
    }
    if (lower.endsWith(".py") || lower === "requirements.txt" || lower === "pyproject.toml") {
      blockers.push("Python workloads require Orivelo Linux (not WebContainer).");
    }
    if (/\.(c|cc|cpp|cxx|h|hpp)$/i.test(lower) || lower === "makefile" || lower === "cmakelists.txt") {
      blockers.push("C/C++ compilation requires Orivelo Linux (not WebContainer).");
    }
    if (lower === "dockerfile" || lower.endsWith(".sh")) {
      warnings.push(`${file.path} may require Linux shell utilities not available in WebContainer.`);
    }
  }

  if (unsupportedDeps.length > 0) {
    blockers.push(
      `Native/incompatible npm package(s) detected: ${Array.from(new Set(unsupportedDeps)).join(", ")}.`,
    );
  }
  if (/\b(python|pip|pytest|flask|django|fastapi|gcc|g\+\+|cmake|makefile)\b/i.test(prompt)) {
    blockers.push("Prompt requests a Python or C/C++ toolchain requiring Orivelo Linux.");
  }

  return {
    compatible: blockers.length === 0,
    blockers: Array.from(new Set(blockers)),
    warnings: Array.from(new Set(warnings)),
    unsupportedDeps: Array.from(new Set(unsupportedDeps)),
  };
}
