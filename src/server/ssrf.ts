/**
 * Orivelo AI — Shared SSRF Protection, Bounded Safe Fetch & Prompt-Injection Fencing
 *
 * Extracted from the retired automations security module so web extraction and
 * autonomous browser safety share one audited, zero-dependency implementation.
 */

import { redactSensitiveText } from "./diagnostics.ts";
import { Problem } from "./security.ts";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function parseIpv4Parts(host: string): [number, number, number, number] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  if ([m[1], m[2], m[3], m[4]].some((p) => p.length > 1 && p.startsWith("0"))) {
    return [255, 255, 255, 255];
  }
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

function isPrivateIpv4(host: string): boolean {
  const clean = host.replace(/\.+$/, "");
  const parts = parseIpv4Parts(clean);
  if (!parts) return false;
  const [a, b, c, d] = parts;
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

function expandIpv6ToWords(raw: string): number[] | null {
  let clean = raw.replace(/^\[|\]$/g, "").toLowerCase().trim();
  if (!clean.includes(":")) return null;
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);

  const lastColon = clean.lastIndexOf(":");
  const tail = clean.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Parts(tail);
    if (!v4 || v4.some((n) => n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const sides = clean.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":").filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((sides.length === 1 && missing !== 0) || missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const h of full) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    words.push(parseInt(h, 16));
  }
  return words;
}

function isPrivateIpv6(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!clean.includes(":")) return false;
  const words = expandIpv6ToWords(clean);
  if (!words) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;

  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 <= 1) {
    return true;
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0xffff || w5 === 0)) {
    const mappedV4 = `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`;
    return isPrivateIpv4(mappedV4);
  }
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    const mappedV4 = `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`;
    return isPrivateIpv4(mappedV4);
  }
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true;
  if (w0 === 0x2001 && (w1 === 0x0db8 || w1 === 0x0000)) return true;
  if (w0 === 0x2002) {
    const mappedV4 = `${(w1 >> 8) & 0xff}.${w1 & 0xff}.${(w2 >> 8) & 0xff}.${w2 & 0xff}`;
    if (isPrivateIpv4(mappedV4)) return true;
  }
  if ((w0 & 0xfe00) === 0xfc00) return true;
  if ((w0 & 0xffc0) === 0xfe80) return true;
  if ((w0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Validates an outbound HTTPS URL against SSRF vectors.
 */
export function validateMonitorUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "Invalid URL format." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Only HTTPS URLs are permitted." };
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
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host)) {
    return { ok: false, reason: "Local or metadata hosts are blocked." };
  }
  if (/\.(local|internal|localhost|home|lan|arpa)$/i.test(host)) {
    return { ok: false, reason: "Private network domains are blocked." };
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^0\d+\./.test(host)) {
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
 * Performs a bounded SSRF-safe HTTPS fetch with manual redirect re-validation.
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
        "User-Agent": "Orivelo-Fetch/1.0 (+https://orivelo-ai-web.forgeai08.workers.dev)",
        Accept: "application/json, text/plain, text/html;q=0.8",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (!location || hop === maxRedirects) {
        throw new Problem(502, "Redirect limit exceeded or missing Location header.");
      }
      try {
        current = new URL(location, check.url).toString();
      } catch {
        throw new Problem(502, "Invalid redirect Location header.");
      }
      continue;
    }

    if (res.status === 204 || res.status === 304) {
      await res.body?.cancel().catch(() => {});
      return {
        status: res.status,
        ok: res.ok,
        latencyMs: Date.now() - started,
        finalUrl: check.url.toString(),
        bodyText: "",
        headers: {
          "content-type": res.headers.get("content-type") ?? "",
        },
      };
    }

    if (!res.body && (options.method ?? "GET") === "GET") {
      return {
        status: res.status,
        ok: res.ok,
        latencyMs: Date.now() - started,
        finalUrl: check.url.toString(),
        bodyText: "",
        headers: {
          "content-type": res.headers.get("content-type") ?? "",
        },
      };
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

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Constant-time comparison for variable-length secrets by comparing their
 * fixed-length SHA-256 digests so secret length is never leaked via timing.
 */
export async function timingSafeEqualSecret(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return timingSafeEqual(hashA, hashB);
}

/**
 * Neutralizes prompt-injection patterns in external HTTP/web text before passing to Qwen.
 */
export function fenceUntrustedText(raw: string, label: string, maxChars = 4000): string {
  const safe = redactSensitiveText(
    raw
      .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
      .replace(
        /<\/?(?:system|assistant|tool_call|think|instruction)[^>]*>|\[\/?(?:UNTRUSTED_DATA|INST|SYS)(?:\s[^\]]*)?\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi,
        "[STRIPPED_TAG]",
      ),
    maxChars,
  );
  return `[UNTRUSTED_DATA source="${label}"]\n${safe}\n[/UNTRUSTED_DATA]`;
}
