/**
 * Orivelo AI — Automations Security Layer
 *
 * - Strict SSRF protection (blocks loopback, RFC1918, link-local, metadata, IPv6 private, bad schemes/ports)
 * - Manual redirect re-validation on every hop
 * - Timing-safe HMAC-SHA256 webhook signature verification + timestamp replay window
 * - Zero plaintext secrets at rest (per-automation HMAC derived from master key OR SHA-256 bearer hash)
 * - Prompt-injection fencing for untrusted HTTP/PR/webhook/research payloads
 * - Approval gate evaluation for repository writes, destructive ops, merges, and deploys
 */

import type { AutomationPermissions } from "../../lib/automations.ts";
import { redactSensitiveText } from "../diagnostics.ts";
import { Problem } from "../security.ts";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean.includes(":")) return false;
  if (clean === "::" || clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
  if (clean.startsWith("fe80:") || clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) return true;
  if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (isPrivateIpv4(mapped)) return true;
  }
  return false;
}

/**
 * Validates an outbound monitoring/probe URL against SSRF vectors.
 */
export function validateMonitorUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "Invalid URL format." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Only HTTPS URLs are permitted for monitoring." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URLs containing credentials are blocked." };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: "Only standard HTTPS port 443 is permitted." };
  }
  if (parsed.href.length > 500) {
    return { ok: false, reason: "URL exceeds maximum length (500 characters)." };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host)) {
    return { ok: false, reason: "Local or metadata hosts are blocked." };
  }
  if (/\.(local|internal|localhost|home|lan|arpa)$/i.test(host)) {
    return { ok: false, reason: "Private network domains are blocked." };
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: "Encoded numeric IP hosts are blocked." };
  }
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    return { ok: false, reason: "Private, loopback, or link-local IP addresses are blocked." };
  }
  if (!host.includes(".")) {
    return { ok: false, reason: "Hostname must be a public fully-qualified domain." };
  }
  return { ok: true, url: parsed };
}

/**
 * Performs a bounded SSRF-safe HTTP/HTTPS fetch with manual redirect re-validation.
 */
export async function safeMonitorFetch(
  targetUrl: string,
  options: {
    method?: "GET" | "HEAD";
    timeoutMs?: number;
    maxRedirects?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{
  status: number;
  ok: boolean;
  latencyMs: number;
  finalUrl: string;
  bodyText: string;
  headers: Record<string, string>;
}> {
  const fetchFn = options.fetchImpl ?? fetch;
  const maxRedirects = Math.max(0, Math.min(3, options.maxRedirects ?? 2));
  const maxBytes = Math.max(1024, Math.min(65536, options.maxBytes ?? 32768));
  const timeoutMs = Math.max(1000, Math.min(15000, options.timeoutMs ?? 8000));

  let current = targetUrl;
  const started = Date.now();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = validateMonitorUrl(current);
    if (!check.ok) {
      throw new Problem(403, `Blocked outbound URL: ${check.reason}`, { code: "ssrf_blocked" });
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const res = await fetchFn(check.url.toString(), {
      method: options.method ?? "GET",
      redirect: "manual",
      signal,
      headers: {
        "User-Agent": "Orivelo-Monitor/1.0 (+https://orivelo-ai-web.forgeai08.workers.dev)",
        Accept: "application/json, text/plain, text/html;q=0.8",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (!location || hop === maxRedirects) {
        throw new Problem(502, "Redirect limit exceeded or missing Location header.");
      }
      current = new URL(location, check.url).toString();
      continue;
    }

    let bodyText = "";
    if ((options.method ?? "GET") === "GET" && res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { value, done } = await reader.read();
          if (done) break;
          const remaining = maxBytes - total;
          chunks.push(value.byteLength > remaining ? value.slice(0, remaining) : value);
          total += Math.min(value.byteLength, remaining);
        }
        await reader.cancel().catch(() => {});
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      bodyText = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    }

    return {
      status: res.status,
      ok: res.ok,
      latencyMs: Date.now() - started,
      finalUrl: check.url.toString(),
      bodyText,
      headers: {
        "content-type": res.headers.get("content-type") ?? "",
      },
    };
  }

  throw new Problem(502, "Too many redirects.");
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Derives a revocable per-automation HMAC signing secret without storing plaintext secrets in DB.
 */
export async function deriveWebhookSigningSecret(
  automationId: string,
  keyVersion: number,
  masterKey = process.env.AUTOMATION_WEBHOOK_MASTER_KEY ?? "",
): Promise<string | null> {
  const trimmed = masterKey.trim();
  if (trimmed.length < 16) return null;
  return hmacSha256Hex(trimmed, `orivelo:webhook:${automationId}:v${keyVersion}`);
}

export async function verifyWebhookSignature(params: {
  rawBody: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  bearerHeader: string | null;
  automationId: string;
  keyVersion: number;
  storedTokenHash: string | null;
  maxSkewSeconds?: number;
  nowMs?: number;
  masterKey?: string;
}): Promise<{ ok: true; method: "hmac" | "bearer" } | { ok: false; reason: string }> {
  const maxSkew = params.maxSkewSeconds ?? 300;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);

  // Preferred: HMAC-SHA256 signature with timestamp replay protection.
  if (params.signatureHeader) {
    if (!params.timestampHeader || !/^\d{9,12}$/.test(params.timestampHeader.trim())) {
      return { ok: false, reason: "Missing or invalid X-Orivelo-Timestamp header." };
    }
    const ts = Number(params.timestampHeader.trim());
    if (Math.abs(nowSec - ts) > maxSkew) {
      return { ok: false, reason: "Webhook timestamp outside allowed replay window." };
    }
    const secret = await deriveWebhookSigningSecret(
      params.automationId,
      params.keyVersion,
      params.masterKey,
    );
    if (!secret) {
      return { ok: false, reason: "Webhook HMAC signing is not configured on the server." };
    }
    const provided = params.signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(provided)) {
      return { ok: false, reason: "Malformed webhook signature." };
    }
    const expected = await hmacSha256Hex(secret, `${ts}.${params.rawBody}`);
    if (!timingSafeEqual(provided, expected)) {
      return { ok: false, reason: "Invalid webhook signature." };
    }
    return { ok: true, method: "hmac" };
  }

  // Alternative: Revocable per-automation bearer token verified against SHA-256 hash in DB.
  if (params.bearerHeader && params.storedTokenHash) {
    const match = params.bearerHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return { ok: false, reason: "Invalid Authorization header format." };
    const tokenHash = await sha256Hex(match[1].trim());
    if (!timingSafeEqual(tokenHash, params.storedTokenHash.toLowerCase())) {
      return { ok: false, reason: "Invalid webhook token." };
    }
    return { ok: true, method: "bearer" };
  }

  return { ok: false, reason: "Missing webhook authentication credentials." };
}

/**
 * Neutralizes prompt-injection patterns in external HTTP / PR / webhook text before passing to Qwen.
 */
export function fenceUntrustedText(raw: string, label: string, maxChars = 4000): string {
  const safe = redactSensitiveText(
    raw
      .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
      .replace(/<\/?(?:system|assistant|tool_call|think)[^>]*>/gi, "[STRIPPED_TAG]"),
    maxChars,
  );
  return `[UNTRUSTED_DATA source="${label}"]\n${safe}\n[/UNTRUSTED_DATA]`;
}

/**
 * Evaluates whether an automation requires explicit human approval before executing.
 */
export function requiresApprovalGate(
  permissions: Partial<AutomationPermissions>,
  templateId?: string | null,
): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (permissions.allowDestructive) reasons.push("destructive operation");
  if (permissions.allowMerge) reasons.push("pull request merge");
  if (permissions.allowDeploy) reasons.push("production deployment");
  if (
    permissions.allowRepoWrite &&
    (permissions.requireApprovalForWrites !== false ||
      templateId === "auto_coding" ||
      templateId === "bug_fix")
  ) {
    reasons.push("repository/file write");
  }
  return { required: reasons.length > 0, reasons };
}

export function sanitizeOutputSummary(text: string, maxChars = 6000): string {
  return redactSensitiveText(text.trim(), maxChars);
}

/**
 * Evaluates a simple dot-notation JSON path equality check for API health probes.
 */
export function evaluateJsonPathEquals(
  bodyText: string,
  path: string,
  expected: string,
): { ok: boolean; actual: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, actual: "<non-json>" };
  }
  const segments = path.split(".").filter(Boolean).slice(0, 8);
  let cur: unknown = parsed;
  for (const seg of segments) {
    if (cur === null || typeof cur !== "object" || !(seg in cur)) {
      return { ok: false, actual: "<missing>" };
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  const actual = typeof cur === "string" ? cur : JSON.stringify(cur);
  return { ok: actual === expected, actual: String(actual).slice(0, 120) };
}
