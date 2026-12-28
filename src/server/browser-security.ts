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
  /\.(?:nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|traefik\.me|127\.0\.0\.1\.nip\.io)$/i;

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
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL format." };
  }
  if (BLOCKED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, reason: `Disallowed URL scheme (${parsed.protocol}).` };
  }
  if (options.allowHttpSubresource && parsed.protocol === "http:") {
    return { ok: false, reason: "Insecure HTTP navigation is blocked; use HTTPS." };
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (DNS_REBINDING_SUFFIX_RE.test(normalizedHost)) {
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

export function stripPromptNoise(raw: string, maxChars = 4000): string {
  return redactSensitiveText(
    raw
      .replace(INVISIBLE_UNICODE_RE, "")
      .replace(/<\/?(?:system|assistant|tool_call|think|instruction)[^>]*>/gi, "[STRIPPED]")
      .replace(/\s+/g, " ")
      .trim(),
    maxChars,
  );
}

/**
 * Wraps untrusted webpage observations in explicit prompt-injection fences
 * before passing to Qwen for reasoning or synthesis.
 */
export function fenceBrowserObservation(obs: BrowserObservation): string {
  const safeHost = (() => {
    try {
      return new URL(obs.url).hostname;
    } catch {
      return "unknown";
    }
  })();

  const elements = obs.interactiveElements
    .slice(0, 35)
    .map((el) => {
      const attrs = [
        el.ref,
        el.role || el.tag,
        el.name ? `"${stripPromptNoise(el.name, 70)}"` : "",
        el.type ? `type=${el.type}` : "",
        el.sensitive ? "SENSITIVE" : "",
        el.disabled ? "DISABLED" : "",
        el.valuePreview ? `val="${el.valuePreview}"` : "",
        el.href ? `href=${el.href.slice(0, 90)}` : "",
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
        `${t.active ? "*" : " "}${t.tabId}: ${stripPromptNoise(t.title || t.url, 60)} (${t.url.slice(0, 100)})`,
    )
    .join("\n");

  const a11y = obs.accessibilityOutline
    .slice(0, 20)
    .map((line) => stripPromptNoise(line, 100))
    .join("\n");

  const rawBody = [
    `URL: ${obs.url}`,
    `Title: ${stripPromptNoise(obs.title, 140)}`,
    `State: ${obs.status} | Ready: ${obs.readyState} | Scroll: ${obs.scrollY}/${Math.max(obs.scrollHeight, obs.viewportHeight)}`,
    tabs ? `Tabs:\n${tabs}` : "",
    elements ? `Interactive Elements:\n${elements}` : "Interactive Elements: none detected",
    a11y ? `Accessibility Outline:\n${a11y}` : "",
    obs.visibleText
      ? `Visible Text:\n${stripPromptNoise(obs.visibleText, 2400)}`
      : "Visible Text: (empty)",
  ]
    .filter(Boolean)
    .join("\n\n");

  return fenceUntrustedText(rawBody, `browser:${safeHost}`, 6000);
}
