import { detectPageError, sanitizeUrlCandidate } from "../lib/browser.ts";
import { researchIntent } from "../lib/router.ts";
import {
  hosts,
  approved,
  browse,
  browseMany,
  publicLink,
  type Activity,
  type Evidence,
} from "./browser.ts";
import { bytes, Problem } from "./security.ts";
import { sanitizeErrorMessage } from "./intelligence.ts";
import {
  assessEvidenceSufficiency,
  isNearDuplicate,
} from "../lib/retrieval.ts";
import type { Job } from "./agent.ts";
import { z } from "zod";

function withTimeout(parent: AbortSignal, ms: number) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, ms);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

export function researchPlan(input: Job) {
  if (input.kind !== "assistant" && input.kind !== "agent") return;
  const p = input.prompt;
  if (
    /^(?:use|run|invoke|call) (?:an? |the )?(?:mcp|external skill)\b/i.test(p)
  )
    throw new Problem(
      503,
      "No authorized MCP server or executable external skill is configured.",
    );
  const route = researchIntent(p, { allowImplicit: input.files.length === 0 });
  if (!route) return;
  const { urls, browser } = route;
  if (
    input.files.length ||
    p.length > 500 ||
    /[@`\n]|(?:password|secret|token|api[ _-]?key|bearer|cookie|credential|private key|sk-|eyJ\w+\.|tvly-|sb_secret_|\b\d{13,19}\b|[\w-]{32,})/i.test(
      p,
    )
  )
    throw new Problem(
      400,
      "Use a short public query without attachments or credentials.",
    );
  if (
    browser &&
    /\b(?:buy|purchase|pay|book|sign in|log in|login|send|submit|upload|post|delete|subscribe|download|fill|type into)\b/i.test(
      p,
    )
  )
    throw new Problem(
      403,
      "Sensitive actions require approval and are disabled in read-only research.",
    );
  if (urls.length > 2 || urls.some((u) => !approved(u)))
    throw new Problem(
      403,
      "Use up to two approved HTTPS documentation URLs without query strings.",
    );
  if (/\b(?:https?:|www\.)/i.test(p) && !urls.length)
    throw new Problem(400, "Supply a complete approved HTTPS URL.");
  const click = p.match(/\bclick\s+(?:on\s+)?["“']([^"”']{1,70})["”']/i)?.[1];
  if (/\bclick\b/i.test(p) && (!click || urls.length !== 1))
    throw new Problem(
      400,
      'Supply one page and a quoted link name, e.g. click "Docs".',
    );
  const compare =
    /\b(compare|comparison|versus|vs)\b/i.test(p) || urls.length === 2;
  const actions = {
    click,
    scroll: /\bscroll\b/i.test(p),
    capture: /\b(screenshot|capture|click|scroll|show me)\b/i.test(p),
  };
  return {
    urls: [...new Set(urls.map((u) => approved(u)!))],
    compare,
    actions,
    search: !urls.length,
    browser,
    query: p,
  };
}

export function checkResearchAccess(plan: ReturnType<typeof researchPlan>) {
  if (plan?.browser && process.env.ORIVELO_BROWSER_FREE !== "1")
    throw new Problem(
      503,
      "Browser unavailable. Free Browser Run is not enabled.",
    );
  if (plan?.search && !process.env.TAVILY_API_KEY?.trim())
    throw new Problem(
      503,
      "Web search unavailable. No free search key configured.",
    );
}

const schema = z.object({
  results: z
    .array(
      z.object({
        url: z.string(),
        content: z.string().nullish(),
        title: z.string().nullish(),
      }),
    )
    .max(10),
});

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 64;
const searchCache = new Map<string, { until: number; results: Evidence[] }>();

export function cleanSearchQuery(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(
      /^(?:please\s+|can you\s+|could you\s+)?(?:search (?:the )?(?:web|online|google)(?:\s+for)?|google\s+(?:search|for)?|web search(?:\s+for)?|look up(?:\s+the)?|find sources(?:\s+for|\s+on)?|research)\s+/i,
      "",
    )
    .replace(
      /^(?:वेब\s+पर\s+खोज(?:ो|ें|िए)?|गूगल\s+पर\s+खोज(?:ो|ें|िए)?|ऑनलाइन\s+खोज(?:ो|ें)?|सर्च\s+करो|ગૂગલ\s+પર\s+શોધો|ઓનલાઇન\s+શોધો|સર્ચ\s+કરો|वेबवर\s+शोधा|गुगलवर\s+शोधा|ऑनलाइन\s+शोधा|माहिती\s+शोधा|सर्च\s+करा)\s+/u,
      "",
    )
    .replace(
      /\s+(?:with citations?|and cite sources?|search karo|google karo|वेब\s+पर\s+खोज(?:ो|ें)?|गूगल\s+पर\s+खोज(?:ो|ें)?|સર્ચ\s+કરો|શોધો|शोधा|सर्च\s+करा)\s*[?.!।]*$/iu,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length >= 2 ? cleaned : raw.trim();
}

/**
 * Reports actual compliant search provider availability without fabricating
 * free Google API access.
 */
export function getSearchProviderStatus() {
  const tavilyConfigured = Boolean(process.env.TAVILY_API_KEY?.trim());
  return {
    activeProvider: tavilyConfigured ? "tavily" : "none",
    google: {
      available: false,
      compliantFreeOpenWebApi: false,
      sunsetDate: "2027-01-01",
      reason:
        "Google Custom Search JSON API is closed to new customers and shuts down January 1, 2027. Programmable Search Engine free widget is capped at 50 domains with ads, and automated google.com scraping triggers anti-bot/CAPTCHA gates.",
    },
    tavily: {
      configured: tavilyConfigured,
      freeTier: true,
      role: "primary_and_fallback",
    },
  };
}

/**
 * Generates a single broader fallback query when an initial search returns
 * zero usable organic results (preserves multilingual script tokens).
 */
export function refineSearchQuery(rawQuery: string): string | null {
  const cleaned = cleanSearchQuery(rawQuery);
  const relaxed = cleaned
    .replace(/["“”'‘’`]/g, "")
    .replace(/\b(?:please|explain|tell me|what is|what are|give me|the|a|an|exact|today|latest|current|best|top|official|website|page)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (
    relaxed.length >= 3 &&
    relaxed.toLowerCase() !== cleaned.toLowerCase()
  ) {
    return relaxed;
  }
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 5) {
    return words.slice(0, 5).join(" ");
  }
  return null;
}

const AD_REDIRECT_HOSTS = new Set([
  "googleadservices.com",
  "adservice.google.com",
  "doubleclick.net",
  "googlesyndication.com",
  "pagead2.googlesyndication.com",
  "taboola.com",
  "outbrain.com",
  "criteo.com",
  "adnxs.com",
  "mgid.com",
]);

const AD_MARKER_RE =
  /^(?:\[?\s*(?:ad|sponsored|promoted|advertisement)\s*\]?[:\s-])/i;

const UNRELIABLE_SNIPPET_RE =
  /\b(?:domain\s+is\s+for\s+sale|buy\s+this\s+domain|parked\s+domain|this\s+account\s+has\s+been\s+suspended|claim\s+your\s+free\s+prize|click\s+here\s+to\s+win)\b/i;

export type SearchResultKind =
  | "official"
  | "authoritative"
  | "organic"
  | "advertisement"
  | "unreliable";

export function classifySearchResult(
  url: string,
  title: string | undefined,
  text: string,
): {
  kind: SearchResultKind;
  score: number;
  official: boolean;
  isAd: boolean;
  unreliableReason: string | null;
  outdatedWarning: string | null;
} {
  let host = "";
  let pathAndQuery = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    pathAndQuery = `${parsed.pathname}${parsed.search}`.toLowerCase();
  } catch {
    return {
      kind: "unreliable",
      score: -10,
      official: false,
      isAd: false,
      unreliableReason: "Malformed URL",
      outdatedWarning: null,
    };
  }

  const isAdHost = [...AD_REDIRECT_HOSTS].some(
    (h) => host === h || host.endsWith("." + h),
  );
  const isAdPath =
    (host === "bing.com" && pathAndQuery.startsWith("/aclick")) ||
    (host.includes("google.") &&
      (pathAndQuery.startsWith("/aclk") || pathAndQuery.startsWith("/pagead")));
  if (isAdHost || isAdPath || (title && AD_MARKER_RE.test(title.trim()))) {
    return {
      kind: "advertisement",
      score: -10,
      official: false,
      isAd: true,
      unreliableReason: "Sponsored or advertisement redirect result",
      outdatedWarning: null,
    };
  }

  const pageErr = detectPageError({ title, text, url });
  if (pageErr.isError || UNRELIABLE_SNIPPET_RE.test(`${title ?? ""} ${text}`)) {
    return {
      kind: "unreliable",
      score: -6,
      official: false,
      isAd: false,
      unreliableReason:
        pageErr.message ?? "Parked, spam, or unreliable page content",
      outdatedWarning: null,
    };
  }

  const auth = scoreSourceAuthority(url, text);
  const isOfficialHost =
    host !== "example.com" &&
    !host.endsWith(".example.com") &&
    [...hosts].some((h) => host === h || host.endsWith("." + h));
  const kind: SearchResultKind = isOfficialHost
    ? "official"
    : auth.official
      ? "authoritative"
      : "organic";

  return {
    kind,
    score: auth.score,
    official: auth.official,
    isAd: false,
    unreliableReason: null,
    outdatedWarning: auth.outdatedWarning,
  };
}

export function getCachedSearchResults(
  query: string,
  docsOnly = false,
  now = Date.now(),
): Evidence[] | null {
  const cacheKey = JSON.stringify([docsOnly, cleanSearchQuery(query).toLowerCase()]);
  const hit = searchCache.get(cacheKey);
  if (hit && hit.until > now) return hit.results;
  return null;
}

const SEARCH_RATE_WINDOW_MS = 60 * 60 * 1000;
const SEARCH_RATE_MAX_PER_ACCOUNT = 20;
const SEARCH_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const SEARCH_DAILY_MAX_GLOBAL = 40;
const SEARCH_MAX_ACCOUNTS = 512;
const accountSearchLog = new Map<string, number[]>();
let globalSearchLog: number[] = [];

export function canonicalizeUrl(raw: string): string | null {
  const cleaned = sanitizeUrlCandidate(raw) ?? raw;
  const safe = publicLink(cleaned);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|msclkid|igshid|si$|mc_cid|mc_eid|ref$|ref_src$)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "");
    }
    return u.toString();
  } catch {
    return safe;
  }
}

export function decomposeResearchQuery(query: string): string[] {
  const clean = query.trim().replace(/\s+/g, " ");
  const cmp = clean.match(
    /^(?:compare|comparison(?:\s+of)?)\s+(.+?)\s+(?:and|vs\.?|versus)\s+(.+?)$/i,
  );
  if (cmp) {
    const a = cmp[1].replace(/[?.!]+$/, "").trim();
    const b = cmp[2].replace(/[?.!]+$/, "").trim();
    if (a.length >= 2 && b.length >= 2) {
      return [`${a} documentation`, `${b} documentation`];
    }
  }
  const vs = clean.match(/^(.+?)\s+(?:vs\.?|versus)\s+(.+?)$/i);
  if (vs) {
    const a = vs[1].replace(/[?.!]+$/, "").trim();
    const b = vs[2].replace(/[?.!]+$/, "").trim();
    if (a.length >= 2 && b.length >= 2) {
      return [`${a} official docs`, `${b} official docs`];
    }
  }
  return [clean];
}

export function fingerprintContent(text: string): string {
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\d\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .slice(0, 64);
  if (!tokens.length) return "";
  return tokens.join("|");
}

const AUTHORITATIVE_HOSTS = new Set([
  "w3.org",
  "ietf.org",
  "rfc-editor.org",
  "arxiv.org",
  "nodejs.org",
  "typescriptlang.org",
  "developer.mozilla.org",
  "react.dev",
  "nextjs.org",
  "developers.cloudflare.com",
  "python.org",
  "docs.python.org",
  "kubernetes.io",
  "supabase.com",
  "postgresql.org",
  "developer.chrome.com",
  "web.dev",
  "docs.github.com",
  "openai.com",
  "anthropic.com",
  "huggingface.co",
  "who.int",
  "un.org",
  "nist.gov",
  "gov.in",
  "nic.in",
  "europa.eu",
]);

export function scoreSourceAuthority(url: string, text: string): {
  score: number;
  official: boolean;
  outdatedWarning: string | null;
} {
  let official = false;
  let authoritative = false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    official =
      host !== "example.com" &&
      !host.endsWith(".example.com") &&
      [...hosts].some((h) => host === h || host.endsWith("." + h));
    authoritative =
      /\.(?:gov|edu)$/i.test(host) ||
      [...AUTHORITATIVE_HOSTS].some((h) => host === h || host.endsWith("." + h));
  } catch {
    official = false;
  }
  const years = [...text.matchAll(/\b(20\d{2})\b/g)].map((m) => Number(m[1]));
  const newestYear = years.length ? Math.max(...years) : null;
  const staleCutoff = new Date().getUTCFullYear() - 4;
  const outdated = newestYear !== null && newestYear <= staleCutoff;
  return {
    score: (official ? 5 : authoritative ? 4 : 1) + (outdated ? -2 : 0),
    official: official || authoritative,
    outdatedWarning: outdated
      ? `Source primarily references ${newestYear}; verify current version docs.`
      : null,
  };
}

export function deduplicateEvidence(items: Evidence[]): Evidence[] {
  const seenUrls = new Set<string>();
  const seenPrints = new Set<string>();
  const classified = items
    .map((item) => {
      const url = canonicalizeUrl(item.url) ?? item.url;
      const cls = classifySearchResult(url, item.title, item.text);
      return {
        item: { ...item, url },
        cls,
        print: fingerprintContent(item.text),
      };
    })
    .filter((entry) => !entry.cls.isAd && entry.cls.kind !== "unreliable")
    .sort((a, b) => b.cls.score - a.cls.score);

  const unique: typeof classified = [];
  for (const entry of classified) {
    if (seenUrls.has(entry.item.url)) continue;
    if (entry.print && seenPrints.has(entry.print)) continue;
    // Collapse reposts/near-duplicates even when a site prepends a headline.
    if (unique.some((prev) => isNearDuplicate(prev.item.text, entry.item.text, 0.72))) {
      continue;
    }
    seenUrls.add(entry.item.url);
    if (entry.print) seenPrints.add(entry.print);
    unique.push(entry);
  }

  // Prefer independent domains early so comparisons reflect multiple sources.
  const firstPass: Evidence[] = [];
  const overflow: Evidence[] = [];
  const seenHosts = new Set<string>();
  for (const entry of unique) {
    let host = "";
    try {
      host = new URL(entry.item.url).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      host = "";
    }
    if (host && !seenHosts.has(host)) {
      seenHosts.add(host);
      firstPass.push(entry.item);
    } else {
      overflow.push(entry.item);
    }
  }
  return [...firstPass, ...overflow];
}

export function computeEvidenceVerification(
  items: ReadonlyArray<{ url: string; title?: string; text?: string; passage?: string }>,
): {
  totalSources: number;
  independentDomains: number;
  officialOrAuthoritativeCount: number;
  outdatedWarnings: string[];
  corroborationLevel: "multi-source" | "single-source" | "insufficient";
} {
  const domains = new Set<string>();
  let officialOrAuthoritativeCount = 0;
  const outdatedWarnings: string[] = [];
  for (const item of items) {
    const body = item.text ?? item.passage ?? "";
    try {
      domains.add(new URL(item.url).hostname.toLowerCase().replace(/^www\./, ""));
    } catch {
      continue;
    }
    const auth = scoreSourceAuthority(item.url, body);
    if (auth.official) officialOrAuthoritativeCount += 1;
    if (auth.outdatedWarning) outdatedWarnings.push(auth.outdatedWarning);
  }
  const independentDomains = domains.size;
  return {
    totalSources: items.length,
    independentDomains,
    officialOrAuthoritativeCount,
    outdatedWarnings: [...new Set(outdatedWarnings)].slice(0, 3),
    corroborationLevel:
      independentDomains >= 2
        ? "multi-source"
        : independentDomains === 1
          ? "single-source"
          : "insufficient",
  };
}

export function clearSearchCache() {
  searchCache.clear();
  accountSearchLog.clear();
  globalSearchLog = [];
}

function enforceSearchQuota(scope: string) {
  const account = (() => {
    try {
      const parsed = JSON.parse(scope);
      return Array.isArray(parsed) && typeof parsed[0] === "string"
        ? parsed[0]
        : scope;
    } catch {
      return scope;
    }
  })();
  const now = Date.now();
  globalSearchLog = globalSearchLog.filter(
    (ts) => now - ts < SEARCH_DAILY_WINDOW_MS,
  );
  if (globalSearchLog.length >= SEARCH_DAILY_MAX_GLOBAL) {
    throw new Problem(
      429,
      "Daily free-tier web search quota reached. Please try again later.",
    );
  }
  const recent = (accountSearchLog.get(account) ?? []).filter(
    (ts) => now - ts < SEARCH_RATE_WINDOW_MS,
  );
  if (recent.length >= SEARCH_RATE_MAX_PER_ACCOUNT) {
    accountSearchLog.set(account, recent);
    throw new Problem(
      429,
      "Web search rate limit reached. Please wait before searching again.",
    );
  }
  recent.push(now);
  accountSearchLog.set(account, recent);
  globalSearchLog.push(now);
  if (accountSearchLog.size > SEARCH_MAX_ACCOUNTS) {
    for (const [k, list] of accountSearchLog) {
      if (!list.length || now - list[list.length - 1] >= SEARCH_RATE_WINDOW_MS) {
        accountSearchLog.delete(k);
      }
      if (accountSearchLog.size <= Math.floor(SEARCH_MAX_ACCOUNTS * 0.75)) break;
    }
    if (accountSearchLog.size > SEARCH_MAX_ACCOUNTS) {
      const oldest = accountSearchLog.keys().next().value;
      if (oldest !== undefined) accountSearchLog.delete(oldest);
    }
  }
}

export interface SearchOptions {
  page?: number;
  excludeDomains?: string[];
  maxResults?: number;
}

export async function search(
  query: string,
  signal: AbortSignal,
  send: Activity,
  docsOnly = false,
  options: SearchOptions = {},
) {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key)
    throw new Problem(
      503,
      "Web search unavailable. No free search key configured.",
    );
  const normalizedQuery = cleanSearchQuery(query);
  const page = Math.max(1, Math.min(3, Math.floor(options.page ?? 1)));
  const maxResults = Math.max(1, Math.min(8, Math.floor(options.maxResults ?? 5)));
  const excludeDomains = (options.excludeDomains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
    .slice(0, 8);
  const cacheKey = JSON.stringify([
    docsOnly,
    page,
    excludeDomains,
    normalizedQuery.toLowerCase(),
  ]);
  const legacyCacheKey = JSON.stringify([docsOnly, normalizedQuery.toLowerCase()]);
  const now = Date.now();
  const hit =
    searchCache.get(cacheKey) ??
    (page === 1 && !excludeDomains.length
      ? searchCache.get(legacyCacheKey)
      : undefined);
  if (hit && hit.until > now) {
    send({ stage: "Using cached web search results" });
    return hit.results;
  }
  const cacheKeyToWrite =
    page === 1 && !excludeDomains.length ? legacyCacheKey : cacheKey;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    send({ stage: attempt ? "Retrying web search" : "Searching the web" });
    console.info("[orivelo:research] search_request", {
      attempt,
      docsOnly,
      page,
      queryLength: normalizedQuery.length,
    });
    const reqTimeout = withTimeout(signal, 12000);
    let response: Response;
    try {
      response = await fetch("https://api.tavily.com/search", {
        method: "POST",
        redirect: "manual",
        signal: reqTimeout.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body: JSON.stringify({
          query: normalizedQuery,
          include_domains: docsOnly ? [...hosts] : undefined,
          exclude_domains: excludeDomains.length ? excludeDomains : undefined,
          max_results: page > 1 ? Math.min(10, maxResults * page) : maxResults,
          search_depth: "basic",
          include_answer: false,
        }),
      });
    } catch (err) {
      reqTimeout.dispose();
      console.error("[orivelo:research] search_fetch_error", {
        attempt,
        errorName: err instanceof Error ? err.name : "UnknownError",
        detail: sanitizeErrorMessage(err),
      });
      if (signal.aborted) throw signal.reason;
      if (!attempt) continue;
      throw new Problem(502, "Unable to reach Tavily web search.");
    }
    try {
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel();
        throw new Problem(502, "Unexpected redirect from Tavily web search.");
      }
      console.info("[orivelo:research] search_response", {
        attempt,
        status: response.status,
        contentType: response.headers.get("content-type"),
        hasBody: Boolean(response.body),
        requestId: response.headers.get("x-request-id"),
        cfRay: response.headers.get("cf-ray"),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403)
          throw new Problem(
            503,
            "Tavily web search authentication failed. Check TAVILY_API_KEY.",
          );
        if (response.status === 400 || response.status === 422)
          throw new Problem(400, "Tavily web search rejected the query.");
        if ([429, 432, 433].includes(response.status))
          throw new Problem(
            429,
            "Tavily web search free-tier quota or rate limit reached.",
          );
        if (!attempt && [502, 503, 504].includes(response.status)) continue;
        throw new Problem(
          503,
          response.status >= 500
            ? "Tavily web search is temporarily unavailable."
            : `Tavily web search returned HTTP ${response.status}.`,
        );
      }
      let data: z.infer<typeof schema>;
      try {
        const raw = new TextDecoder().decode(await bytes(response, 262144));
        data = schema.parse(JSON.parse(raw));
      } catch (err) {
        if (err instanceof Problem) throw err;
        console.error("[orivelo:research] search_parse_error", {
          errorName: err instanceof Error ? err.name : "UnknownError",
          detail: sanitizeErrorMessage(err),
        });
        throw new Problem(502, "Invalid response format from Tavily web search.");
      }
      const rawSources: Evidence[] = [];
      for (const r of data.results) {
        const url = canonicalizeUrl(r.url);
        const content = r.content?.trim();
        if (url && content)
          rawSources.push({
            url,
            text: content.slice(0, 2400),
            title: r.title?.trim().slice(0, 140) || undefined,
          });
      }
      const deduped = deduplicateEvidence(rawSources);
      const paged =
        page > 1 ? deduped.slice((page - 1) * maxResults, page * maxResults) : deduped;
      const finalResults = paged.length ? paged : deduped;
      if (finalResults.length) {
        for (const [k, v] of searchCache) {
          if (v.until <= now) searchCache.delete(k);
        }
        if (searchCache.size >= SEARCH_CACHE_MAX) {
          searchCache.delete(searchCache.keys().next().value!);
        }
        searchCache.set(cacheKeyToWrite, {
          until: now + SEARCH_CACHE_TTL_MS,
          results: finalResults,
        });
        return finalResults;
      }
      break;
    } finally {
      reqTimeout.dispose();
    }
  }
  throw new Problem(422, "No usable public search results.");
}

type Plan = NonNullable<ReturnType<typeof researchPlan>>;
// Short-lived, account- and conversation-bound checkpoints. No credentials or images.
const checkpoints = new Map<string, { until: number; results: Evidence[] }>();
const QUERY_STOPWORDS = new Set([
  "what", "when", "where", "which", "with", "from", "that", "this", "have",
  "about", "into", "your", "does", "will", "should", "could", "would",
  "please", "search", "find", "look", "compare", "latest", "current",
  "क्या", "हैं", "है", "का", "की", "के", "में", "और", "पर", "से", "को", "यह", "वह",
  "आहे", "आहेत", "काय", "आणि", "पण", "साठी", "बद्दल", "हे", "ते",
  "છે", "શું", "અને", "પર", "માટે", "આ", "તે", "ની", "નું", "નો",
]);

function stripInvisibleChars(value: string): string {
  return value.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
}

export async function research(
  plan: Plan,
  scope: string,
  structured: boolean,
  parent: AbortSignal,
  send: Activity,
  tools: {
    search?: typeof search;
    browse?: typeof browse;
    browseMany?: typeof browseMany;
  } = { search, browse, browseMany },
  quota?: {
    check: () => Promise<void>;
    record: () => Promise<void>;
  },
  onEvidence?: (items: Array<{ url: string; title?: string; passage: string }>) => void,
  onVerification?: (meta: ReturnType<typeof computeEvidenceVerification>) => void,
) {
  const overall = withTimeout(parent, 35000);
  const signal = overall.signal;
  const sources: Evidence[] = [];
  const tasks: {
    id: string;
    priority: number;
    after: string[];
    run: () => Promise<void>;
  }[] = [];
  const done = new Set<string>();
  const cached = async (id: string, run: () => Promise<Evidence[]>) => {
    const key = JSON.stringify([scope, plan.query, id]);
    const prior = checkpoints.get(key);
    if (prior && prior.until > Date.now()) {
      send({ stage: "Resuming from validated " + id });
      return prior.results;
    }
    const results = await run();
    signal.throwIfAborted();
    if (
      !results.length ||
      results.some((r) => !publicLink(r.url) || !r.text.trim())
    )
      throw new Problem(422, "No verified source.");
    const now = Date.now();
    for (const [k, v] of checkpoints) {
      if (v.until <= now) checkpoints.delete(k);
    }
    if (checkpoints.size >= 48)
      checkpoints.delete(checkpoints.keys().next().value!);
    checkpoints.set(key, { until: now + 60000, results });
    return results;
  };
  let hits: Evidence[] = [];
  if (plan.search)
    tasks.push({
      id: "search",
      priority: 2,
      after: [],
      run: async () => {
        hits = await cached("search", async () => {
          const runSearch = tools.search ?? search;
          const cleaned = cleanSearchQuery(plan.query);
          const subQueries =
            plan.compare && !plan.urls.length
              ? decomposeResearchQuery(cleaned).slice(0, 2)
              : [cleaned];
          const allCached =
            runSearch === search
              ? subQueries.map((q) => getCachedSearchResults(q, plan.browser))
              : null;
          if (allCached && allCached.every(Boolean)) {
            send({ stage: "Using cached web search results" });
            return deduplicateEvidence(allCached.flatMap((r) => r ?? []));
          }
          enforceSearchQuota(scope);
          if (quota) await quota.check();
          let res: Evidence[];
          if (subQueries.length > 1) {
            const settled = await Promise.allSettled(
              subQueries.map((q) => runSearch(q, signal, send, plan.browser)),
            );
            const combined = settled.flatMap((s) =>
              s.status === "fulfilled" ? s.value : [],
            );
            if (!combined.length) {
              const firstErr = settled.find((s) => s.status === "rejected");
              throw firstErr && firstErr.status === "rejected"
                ? firstErr.reason
                : new Problem(422, "No usable public search results.");
            }
            res = deduplicateEvidence(combined);
          } else {
            const attempted = new Set<string>([subQueries[0].toLowerCase()]);
            try {
              res = await runSearch(subQueries[0], signal, send, plan.browser);
            } catch (err) {
              // Automatically refine query ONCE when primary search returned no usable organic results.
              if (
                !signal.aborted &&
                err instanceof Problem &&
                err.status === 422
              ) {
                const refined = refineSearchQuery(subQueries[0]);
                if (refined && !attempted.has(refined.toLowerCase())) {
                  attempted.add(refined.toLowerCase());
                  send({ stage: "Refining web search query" });
                  res = await runSearch(refined, signal, send, plan.browser);
                } else {
                  throw err;
                }
              } else {
                throw err;
              }
            }
          }
          if (quota) await quota.record();
          // Corrective RAG (CRAG): when live organic search returns hits that miss
          // core query terms, run ONE targeted refinement retry and merge via dedup.
          if (runSearch === search && !signal.aborted && res.length > 0 && !plan.urls.length) {
            const sufficiency = assessEvidenceSufficiency(cleaned, res);
            if (sufficiency.status === "insufficient" && sufficiency.refinedQueryHint) {
              try {
                enforceSearchQuota(scope);
                if (quota) await quota.check();
                send({ stage: "Refining search for stronger evidence" });
                const retryHits = await runSearch(
                  sufficiency.refinedQueryHint,
                  signal,
                  send,
                  plan.browser,
                  { maxResults: 4 },
                );
                if (quota) await quota.record();
                if (retryHits.length) {
                  res = deduplicateEvidence([...res, ...retryHits]);
                }
              } catch {
                // Keep primary verified hits if corrective retry fails.
              }
            }
          }
          // Phase 6.3: For comparison research that returned only 1 domain, run one
          // targeted independent-source Tavily query excluding that domain.
          if (plan.compare && !plan.urls.length && res.length > 0 && !signal.aborted) {
            const uniqueHosts = [
              ...new Set(
                res
                  .map((r) => {
                    try {
                      return new URL(r.url).hostname.toLowerCase().replace(/^www\./, "");
                    } catch {
                      return "";
                    }
                  })
                  .filter(Boolean),
              ),
            ];
            if (uniqueHosts.length === 1) {
              try {
                send({ stage: "Checking an independent source for comparison" });
                const extra = await runSearch(
                  cleaned,
                  signal,
                  send,
                  plan.browser,
                  { excludeDomains: [uniqueHosts[0]], maxResults: 3 },
                );
                if (extra.length) {
                  res = deduplicateEvidence([...res, ...extra]);
                }
              } catch {
                // Keep primary verified results cleanly if secondary lookup fails.
              }
            }
          }
          return res;
        });
        if (!plan.browser) sources.push(...hits);
      },
    });
  if (plan.browser)
    tasks.push({
      id: "browser",
      priority: 1,
      after: plan.search ? ["search"] : [],
      run: async () => {
        const optionalBrowse =
          plan.search && !plan.urls.length && !plan.actions.capture;
        try {
          const targets = plan.search
            ? hits
                .map((h) => h.url)
                .filter(approved)
                .slice(0, 2)
            : plan.urls;
          if (!targets.length)
            throw new Problem(
              422,
              "No approved browser destination found. Try a direct documentation URL.",
            );
          const browseFn = tools.browse ?? browse;
          if (targets.length > 1 && tools.browseMany && !plan.actions.capture) {
            const uncached: string[] = [];
            for (const site of targets) {
              const key = JSON.stringify([scope, plan.query, site]);
              const prior = checkpoints.get(key);
              if (prior && prior.until > Date.now()) {
                send({ stage: "Resuming from validated " + site });
                sources.push(...prior.results);
              } else {
                uncached.push(site);
              }
            }
            if (uncached.length) {
              const batch = await tools.browseMany(
                uncached,
                plan.actions,
                send,
                signal,
              );
              signal.throwIfAborted();
              if (
                !batch.length ||
                batch.some((r) => !publicLink(r.url) || !r.text.trim())
              )
                throw new Problem(422, "No verified source.");
              for (const site of uncached) {
                const siteResults = batch.filter((r) => r.url.startsWith(site));
                if (siteResults.length) {
                  checkpoints.set(JSON.stringify([scope, plan.query, site]), {
                    until: Date.now() + 60000,
                    results: siteResults,
                  });
                }
              }
              sources.push(...batch);
            }
            return;
          }
          for (const site of targets) {
            signal.throwIfAborted();
            const run = () => browseFn(site, plan.actions, send, signal);
            sources.push(
              ...(plan.actions.capture ? await run() : await cached(site, run)),
            );
          }
        } catch (err) {
          if (signal.aborted || !optionalBrowse || !hits.length) throw err;
          console.warn("[orivelo:research] optional_browser_fallback", {
            errorName: err instanceof Error ? err.name : "UnknownError",
            detail: sanitizeErrorMessage(err),
          });
          send({ stage: "Browser inspection unavailable; using web search results" });
        }
      },
    });
  send({
    stage:
      "Planned " +
      tasks.map((t) => t.id).join(" → ") +
      " → " +
      (plan.compare ? "compare" : "extract") +
      " → verify",
  });
  try {
    while (done.size < tasks.length) {
      signal.throwIfAborted();
      const task = tasks
        .filter((t) => !done.has(t.id) && t.after.every((id) => done.has(id)))
        .sort((a, b) => b.priority - a.priority)[0];
      if (!task) throw new Problem(422, "Unresolved research dependency.");
      await task.run();
      done.add(task.id);
    }
    signal.throwIfAborted();
    if (plan.search && plan.browser && hits.length) {
      const seen = new Set(sources.map((s) => s.url));
      for (const hit of hits) {
        if (sources.length >= 5) break;
        if (!seen.has(hit.url)) {
          seen.add(hit.url);
          sources.push(hit);
        }
      }
    }
    send({ stage: "Checking sources and extracting relevant passages" });
    if (!sources.length) throw new Problem(422, "No readable sources.");
    if (plan.compare && sources.length < 2)
      throw new Problem(422, "Comparison needs at least two readable sources.");
    const terms = new Set(
      (plan.query.toLowerCase().match(/[\p{L}\p{M}\d]{3,}/gu) ?? []).filter(
        (w) => !QUERY_STOPWORDS.has(w),
      ),
    );
    const evidence = sources.map(({ url, text, title }) => {
      const normalized = stripInvisibleChars(text).replace(/\s+/g, " ").trim();
      const sentences = normalized.split(/(?<=[.!?।！？])\s+/u);
      const score = (s: string) =>
        (s.toLowerCase().match(/[\p{L}\p{M}\d]{3,}/gu) ?? []).filter((w) =>
          terms.has(w),
        ).length;
      const passage = sentences
        .map((s, i) => ({ s, i, rank: score(s) }))
        .sort((a, b) => b.rank - a.rank || a.i - b.i)
        .slice(0, 4)
        .sort((a, b) => a.i - b.i)
        .map((x) => x.s)
        .join(" ")
        .trim()
        .slice(0, 1000);
      return { url, passage, title: title ? stripInvisibleChars(title) : undefined };
    });
    if (evidence.some((e) => !e.passage))
      throw new Problem(422, "Empty source excerpt.");
    onEvidence?.(evidence);
    const verification = computeEvidenceVerification(evidence);
    const crag = assessEvidenceSufficiency(
      plan.query,
      evidence.map((e) => ({ url: e.url, title: e.title, text: e.passage })),
    );
    if (crag.status !== "sufficient") {
      verification.outdatedWarnings = [
        ...verification.outdatedWarnings,
        `Evidence coverage note: ${crag.reason}`,
      ].slice(0, 4);
    }
    onVerification?.(verification);
    if (structured) return JSON.stringify({ evidence, verification });
    const sanitizeText = (value: string) =>
      stripInvisibleChars(value).replace(/[\p{P}\p{S}]/gu, (c) =>
        /^[!-~]$/.test(c) ? "&#" + c.codePointAt(0) + ";" : c,
      );
    const rows = evidence.map(({ url, passage, title }, i) => {
      const safe = sanitizeText(passage);
      const label = title ? sanitizeText(title) : new URL(url).hostname;
      const citation = "[" + (i + 1) + " · " + label + "](<" + url + ">)";
      return plan.compare
        ? "| " + citation + " | " + safe + " |"
        : citation + "\n\n> " + safe;
    });
    return plan.compare
      ? "| Source | Relevant excerpt |\n|---|---|\n" + rows.join("\n")
      : "**Source excerpts**\n\n" + rows.join("\n\n");
  } catch (error) {
    if (signal.aborted)
      throw new Problem(504, "Research stopped or timed out.");
    if (error instanceof Problem) throw error;
    console.error("[orivelo:research] research_error", {
      errorName: error instanceof Error ? error.name : "UnknownError",
      detail: sanitizeErrorMessage(error),
    });
    throw new Problem(
      503,
      plan.browser && !plan.search
        ? "Browser inspection failed unexpectedly. Please retry."
        : "Web search failed unexpectedly. Please retry.",
    );
  } finally {
    overall.dispose();
  }
}
