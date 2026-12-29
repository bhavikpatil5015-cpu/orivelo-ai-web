/**
 * Orivelo AI — Browser Security & SSRF Protection Layer
 *
 * Reuses the audited SSRF validator and prompt-injection fencing from
 * `src/server/automations/security.ts` so there is one source of truth.
 */

import {
  fenceUntrustedText,
  validateMonitorUrl,
} from "./automations/security.ts";
import { redactSensitiveText } from "./diagnostics.ts";
import type { BrowserObservation } from "../lib/browser.ts";

const CREDENTIAL_FIELD_RE =
  /\b(?:password|passwd|pwd|passcode|pin|otp|2fa|mfa|totp|secret|token|api[_\s-]?key|authorization|bearer|card|cvv|cvc|iban|ssn)\b/i;

const INVISIBLE_UNICODE_RE =
  /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

// Known wildcard DNS rebinding domains that resolve arbitrary IPs (including 127.0.0.1 / 169.254.169.254).
const DNS_REBINDING_SUFFIX_RE =
  /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|traefik\.me|rbndr\.us|1u\.ms|localho\.st|v4\.me|dns\.rebind|rebind\.network|rebind\.it)$/i;

const BLOCKED_PROTOCOLS = new Set([
  "javascript:",
  "data:",
  "file:",
  "blob:",
  "chrome:",
  "chrome-extension:",
  "devtools:",
  "view-source:",
  "ftp:",
  "ws:",
  "wss:",
]);

/**
 * Validates any URL a browser session may navigate to or request.
 * Blocks private networks, loopback, link-local, metadata, IPv6 mapped,
 * encoded numeric IPs, DNS rebinding wildcard domains, credentials in URLs,
 * non-443 ports, and unsafe schemes.
 */
export function validateBrowserUrl(
  raw: string,
  options: { allowInternalBlank?: boolean; allowHttpSubresource?: boolean } = {},
): { ok: true; url: string; hostname: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Empty URL." };
  if (options.allowInternalBlank && trimmed === "about:blank") {
    return { ok: true, url: "about:blank", hostname: "" };
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    return { ok: false, reason: "URL contains disallowed control characters or backslashes." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL format." };
  }
  if (BLOCKED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, reason: `Disallowed URL scheme (${parsed.protocol}).` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Insecure HTTP navigation is blocked; use HTTPS." };
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    DNS_REBINDING_SUFFIX_RE.test(normalizedHost) ||
    /(?:^|\.)(?:127\.0\.0\.1|0\.0\.0\.0|169\.254\.169\.254)\./.test(normalizedHost)
  ) {
    return { ok: false, reason: "Wildcard DNS-rebinding domain is blocked." };
  }
  const check = validateMonitorUrl(parsed.toString());
  if (!check.ok) return check;
  check.url.hash = "";
  return {
    ok: true,
    url: check.url.toString(),
    hostname: normalizedHost,
  };
}

/**
 * Prevents malicious page scripts from POSTing exfiltrated page data to
 * arbitrary cross-origin endpoints.
 */
export function isAllowedRequestMethodForOrigin(
  method: string,
  requestUrl: string,
  pageUrl: string,
): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
  if (m !== "POST") return false;
  try {
    const reqOrigin = new URL(requestUrl).origin;
    const pageOrigin = new URL(pageUrl).origin;
    return reqOrigin === pageOrigin;
  } catch {
    return false;
  }
}

/**
 * Validates every hop in a redirect chain against SSRF rules.
 */
export function validateRedirectChain(
  urls: readonly string[],
): { ok: true } | { ok: false; blockedUrl: string; reason: string } {
  for (const url of urls) {
    const check = validateBrowserUrl(url);
    if (!check.ok) {
      return { ok: false, blockedUrl: url, reason: check.reason };
    }
  }
  return { ok: true };
}

/**
 * Strips sensitive form input values so credentials/OTPs/cards never enter
 * Qwen context, checkpoints, SSE streams, or chat history.
 */
export function redactFormValue(
  fieldType: string | undefined,
  fieldName: string | undefined,
  value: string | undefined,
): { valuePreview?: string; sensitive: boolean } {
  const t = (fieldType ?? "").toLowerCase();
  const n = fieldName ?? "";
  const isSensitive =
    t === "password" ||
    t === "hidden" ||
    CREDENTIAL_FIELD_RE.test(n) ||
    Boolean(
      value &&
        /(?:sk-[a-z0-9_-]{12,}|tvly-[a-z0-9_-]{10,}|sb_secret_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b\d{13,19}\b)/i.test(
          value,
        ),
    );
  if (isSensitive) {
    return { valuePreview: value ? "[REDACTED]" : undefined, sensitive: true };
  }
  return {
    valuePreview: value ? value.replace(/\s+/g, " ").trim().slice(0, 60) : undefined,
    sensitive: false,
  };
}

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|access_token|refresh_token|id_token|auth_?token|api_?key|x-api-key|key|secret|sig|signature|code|auth|authorization|bearer|password|passwd|pwd|pass|pin|otp|cvv|cvc|card|session|session_?id|sessionid|sid|jwt|cookie|csrf|nonce|client_secret)$/i;

/**
 * Redacts sensitive query parameters AND hash fragment params (e.g. OAuth implicit
 * `#access_token=...`) before logging, storing in checkpoints/DB, rendering in
 * chat cards, or passing into Qwen context.
 */
export function redactSensitiveUrl(raw: string): string {
  try {
    const u = new URL(raw);
    let mutated = false;
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        u.searchParams.set(key, "[REDACTED]");
        mutated = true;
      }
    }
    if (u.hash && u.hash.includes("=")) {
      const frag = new URLSearchParams(u.hash.slice(1));
      let hashMutated = false;
      for (const key of [...frag.keys()]) {
        if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
          frag.set(key, "[REDACTED]");
          hashMutated = true;
        }
      }
      if (hashMutated) {
        u.hash = frag.toString();
        mutated = true;
      }
    }
    return mutated ? u.toString() : raw;
  } catch {
    return raw;
  }
}

export function stripPromptNoise(raw: string, maxChars = 4000): string {
  return redactSensitiveText(
    raw
      .replace(INVISIBLE_UNICODE_RE, "")
      .replace(
        /<\/?(?:system|assistant|tool_call|think|instruction)[^>]*>|\[\/?(?:UNTRUSTED_DATA|INST|SYS)\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi,
        "[STRIPPED]",
      )
      .replace(/\s+/g, " ")
      .trim(),
    maxChars,
  );
}

/**
 * Wraps untrusted webpage observations in explicit prompt-injection fences
 * before passing to Qwen for reasoning or synthesis.
 */
export function fenceBrowserObservation(
  obs: BrowserObservation,
  options: { compact?: boolean } = {},
): string {
  const safeHost = (() => {
    try {
      return new URL(obs.url).hostname;
    } catch {
      return "unknown";
    }
  })();

  const elLimit = options.compact ? 22 : 35;
  const textLimit = options.compact ? 1400 : 2400;
  const a11yLimit = options.compact ? 12 : 20;
  const totalBudget = options.compact ? 4200 : 6000;

  const elements = obs.interactiveElements
    .slice(0, elLimit)
    .map((el) => {
      const attrs = [
        el.ref,
        el.role || el.tag,
        el.name ? `"${stripPromptNoise(el.name, 70)}"` : "",
        el.type ? `type=${el.type}` : "",
        el.sensitive ? "SENSITIVE" : "",
        el.disabled ? "DISABLED" : "",
        el.inShadowDom ? "SHADOW" : "",
        typeof el.frameIndex === "number" ? `IFRAME:${el.frameIndex}` : "",
        el.valuePreview ? `val="${el.valuePreview}"` : "",
        el.href ? `href=${redactSensitiveUrl(el.href).slice(0, 90)}` : "",
        el.rect
          ? `@${Math.round(el.rect.x + el.rect.width / 2)},${Math.round(el.rect.y + el.rect.height / 2)}`
          : "",
        el.options?.length
          ? `opts=[${el.options
              .slice(0, 6)
              .map((o) => `${o.value}:${stripPromptNoise(o.label, 24)}`)
              .join(",")}]`
          : "",
      ].filter(Boolean);
      return `- ${attrs.join(" ")}`;
    })
    .join("\n");

  const tabs = obs.tabs
    .map(
      (t) =>
        `${t.active ? "*" : " "}${t.tabId}: ${stripPromptNoise(t.title || t.url, 60)} (${redactSensitiveUrl(t.url).slice(0, 100)})`,
    )
    .join("\n");

  const intel = obs.pageIntel
    ? `Page Intel: type=${obs.pageIntel.pageType}, lang=${obs.pageIntel.language}, flags=[${[
        obs.pageIntel.hasSearch ? "search" : "",
        obs.pageIntel.hasPagination ? "pagination" : "",
        obs.pageIntel.hasFilters ? "filters" : "",
        obs.pageIntel.hasTables ? `tables:${obs.pageIntel.tableCount}` : "",
        obs.pageIntel.hasDialogs ? "dialog" : "",
        obs.pageIntel.hasConsentBanner ? "consent" : "",
        obs.pageIntel.hasCanvas ? `canvas:${obs.pageIntel.canvasCount}` : "",
        obs.pageIntel.frameCount ? `frames:${obs.pageIntel.frameCount}` : "",
        obs.pageIntel.isLoading ? "loading" : "",
      ]
        .filter(Boolean)
        .join(",")}]${obs.pageIntel.errorBanner ? ` error="${stripPromptNoise(obs.pageIntel.errorBanner, 100)}"` : ""}`
    : "";

  const tablesSummary = obs.tables?.length
    ? `Tables:\n${obs.tables
        .slice(0, 2)
        .map(
          (t) =>
            `${t.caption ? `[${stripPromptNoise(t.caption, 40)}] ` : ""}${t.headers.slice(0, 6).join(" | ")} (${t.totalRows} rows)`,
        )
        .join("\n")}`
    : "";

  const a11y = obs.accessibilityOutline
    .slice(0, a11yLimit)
    .map((line) => stripPromptNoise(line, 100))
    .join("\n");

  const rawBody = [
    `URL: ${redactSensitiveUrl(obs.url)}`,
    `Title: ${stripPromptNoise(obs.title, 140)}`,
    `State: ${obs.status} | Ready: ${obs.readyState} | Viewport: ${obs.viewportWidth ?? 1024}x${obs.viewportHeight} | Scroll: ${obs.scrollY}/${Math.max(obs.scrollHeight, obs.viewportHeight)}`,
    intel,
    obs.screenshotSuppressedReason
      ? `Screenshot suppressed: ${obs.screenshotSuppressedReason}`
      : "",
    tabs ? `Tabs:\n${tabs}` : "",
    elements ? `Interactive Elements:\n${elements}` : "Interactive Elements: none detected",
    tablesSummary,
    a11y ? `Accessibility Outline:\n${a11y}` : "",
    obs.visibleText
      ? `Visible Text:\n${stripPromptNoise(obs.visibleText, textLimit)}`
      : "Visible Text: (empty)",
  ]
    .filter(Boolean)
    .join("\n\n");

  return fenceUntrustedText(rawBody, `browser:${safeHost}`, totalBudget);
}
