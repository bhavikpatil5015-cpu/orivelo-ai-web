/**
 * Orivelo AI — Lightweight SSRF-Safe Webpage Extractor
 *
 * Fast, low-cost tier between web search and full Cloudflare Browser Run.
 * Reuses `safeMonitorFetch` (manual redirect re-validation, bounded bytes,
 * SSRF blocking) and detects JS-rendered / SPA shells so only pages that
 * truly require Chromium launch a real browser session.
 */

import {
  detectPageError,
  sanitizeUrlCandidate,
  type PageErrorDetection,
} from "../lib/browser.ts";
import { safeMonitorFetch } from "./automations/security.ts";
import { stripPromptNoise, validateBrowserUrl } from "./browser-security.ts";
import { Problem } from "./security.ts";

export interface ExtractedWebpage {
  url: string;
  finalUrl: string;
  title: string;
  description: string;
  text: string;
  links: Array<{ text: string; url: string }>;
  status: number;
  latencyMs: number;
  needsBrowser: boolean;
  needsBrowserReason?: string;
  isError?: boolean;
  errorKind?: PageErrorDetection["kind"];
  errorMessage?: string;
}

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#(\d{1,6});/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => {
      const code = parseInt(h, 16);
      return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (m, name) => ENTITY_MAP[name.toLowerCase()] ?? m);
}

/**
 * Pure parser for HTML extraction and SPA/JS-shell detection (easy to unit test).
 */
export function parseExtractedHtml(
  html: string,
  baseUrl: string,
  maxChars = 6000,
): Pick<
  ExtractedWebpage,
  "title" | "description" | "text" | "links" | "needsBrowser" | "needsBrowserReason"
> {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = stripPromptNoise(
    decodeHtmlEntities((titleMatch?.[1] ?? "").replace(/<[^>]+>/g, " ")),
    160,
  );

  const descMatch =
    html.match(
      /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i,
    ) ??
    html.match(
      /<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i,
    );
  const description = stripPromptNoise(
    decodeHtmlEntities(descMatch?.[1] ?? ""),
    300,
  );

  const scriptCount = (html.match(/<script\b/gi) ?? []).length;
  const hasSpaMount =
    /<div[^>]+id=["'](?:root|app|__next|__nuxt|svelte)["'][^>]*>\s*<\/div>/i.test(
      html,
    );

  // Extract safe public links before stripping tags.
  const links: Array<{ text: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const linkRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null && links.length < 20) {
    try {
      const resolved = new URL(decodeHtmlEntities(m[1].trim()), baseUrl).toString();
      const check = validateBrowserUrl(resolved);
      if (!check.ok || seenUrls.has(check.url)) continue;
      const label = stripPromptNoise(
        decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " ")),
        80,
      );
      if (!label) continue;
      seenUrls.add(check.url);
      links.push({ text: label, url: check.url });
    } catch {
      continue;
    }
  }

  // Strip non-content sections.
  const mainMatch =
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ??
    html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const source = mainMatch?.[1] ?? bodyMatch?.[1] ?? html;

  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:script|style|noscript|svg|template|iframe|canvas|head)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|template|iframe|canvas|head)>/gi, " ")
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = stripPromptNoise(decodeHtmlEntities(cleaned), maxChars);

  // Detect client-side JS-only / anti-bot / empty shells.
  let needsBrowser = false;
  let needsBrowserReason: string | undefined;
  if (
    /\b(?:enable javascript|you need to enable javascript|javascript is required|please enable cookies|checking your browser)\b/i.test(
      text,
    )
  ) {
    needsBrowser = true;
    needsBrowserReason = "Page explicitly requires JavaScript execution.";
  } else if (hasSpaMount && text.length < 220) {
    needsBrowser = true;
    needsBrowserReason = "Empty SPA mount container detected.";
  } else if (scriptCount >= 3 && text.length < 180) {
    needsBrowser = true;
    needsBrowserReason = "Minimal static HTML with multiple scripts suggests JS rendering.";
  } else if (!text) {
    needsBrowser = true;
    needsBrowserReason = "No readable static text returned.";
  }

  return {
    title,
    description,
    text,
    links,
    needsBrowser,
    needsBrowserReason,
  };
}

/**
 * Fetches and extracts readable content from a public HTTPS webpage without
 * launching Chromium.
 */
export async function extractWebpage(
  targetUrl: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
    maxChars?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<ExtractedWebpage> {
  const cleanedTarget = sanitizeUrlCandidate(targetUrl) ?? targetUrl;
  const valid = validateBrowserUrl(cleanedTarget);
  if (!valid.ok) {
    throw new Problem(403, `Blocked URL: ${valid.reason}`, { code: "ssrf_blocked" });
  }

  const res = await safeMonitorFetch(valid.url, {
    method: "GET",
    timeoutMs: options.timeoutMs ?? 8000,
    maxRedirects: 3,
    maxBytes: options.maxBytes ?? 65536,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });

  const finalCheck = validateBrowserUrl(res.finalUrl);
  if (!finalCheck.ok) {
    throw new Problem(403, `Blocked redirect destination: ${finalCheck.reason}`, {
      code: "ssrf_blocked",
    });
  }

  const contentType = (res.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const text = stripPromptNoise(res.bodyText, options.maxChars ?? 6000);
    const errInfo = detectPageError({
      status: res.status,
      title: new URL(finalCheck.url).hostname,
      text,
      url: finalCheck.url,
    });
    return {
      url: valid.url,
      finalUrl: finalCheck.url,
      title: new URL(finalCheck.url).hostname,
      description: "JSON endpoint",
      text,
      links: [],
      status: res.status,
      latencyMs: res.latencyMs,
      needsBrowser: false,
      isError: errInfo.isError,
      errorKind: errInfo.kind,
      errorMessage: errInfo.message,
    };
  }
  if (contentType.includes("text/plain") || contentType.includes("text/markdown")) {
    const text = stripPromptNoise(res.bodyText, options.maxChars ?? 6000);
    const errInfo = detectPageError({
      status: res.status,
      title: new URL(finalCheck.url).hostname,
      text,
      url: finalCheck.url,
    });
    return {
      url: valid.url,
      finalUrl: finalCheck.url,
      title: new URL(finalCheck.url).hostname,
      description: "",
      text,
      links: [],
      status: res.status,
      latencyMs: res.latencyMs,
      needsBrowser: false,
      isError: errInfo.isError,
      errorKind: errInfo.kind,
      errorMessage: errInfo.message,
    };
  }

  const parsed = parseExtractedHtml(
    res.bodyText,
    finalCheck.url,
    options.maxChars ?? 6000,
  );
  const errInfo = detectPageError({
    status: res.status,
    title: parsed.title,
    text: parsed.text,
    url: finalCheck.url,
  });
  // Never waste free-tier Chromium launches on dead 4xx/5xx or explicit soft-404 pages.
  const isGoogleSorry =
    /https?:\/\/(?:www\.)?google\.[a-z.]+\/sorry\b/i.test(finalCheck.url) ||
    /\bunusual traffic from your computer network\b/i.test(parsed.text);
  const needsBrowser =
    errInfo.isError || isGoogleSorry ? false : parsed.needsBrowser;

  return {
    url: valid.url,
    finalUrl: finalCheck.url,
    status: res.status,
    latencyMs: res.latencyMs,
    ...parsed,
    needsBrowser,
    needsBrowserReason: needsBrowser ? parsed.needsBrowserReason : undefined,
    isError: errInfo.isError || isGoogleSorry,
    errorKind: isGoogleSorry ? "forbidden" : errInfo.kind,
    errorMessage: isGoogleSorry
      ? "Google displayed an automated-traffic verification check; use compliant web search fallback instead."
      : errInfo.message,
  };
}
