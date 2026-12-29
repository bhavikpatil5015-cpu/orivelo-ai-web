/**
 * Orivelo AI — Real Cloud Browser Session Manager (Cloudflare Browser Run)
 *
 * Uses `@cloudflare/puppeteer` v3.0.0 and the existing `ORIVELO_BROWSER` binding.
 * Guarantees:
 * - Strict per-user session isolation (never shares cookies/tabs/sessionIds across users)
 * - Real dynamic JavaScript-enabled Chromium pages with SSRF request interception
 * - Session reuse & restoration via `connect()` when healthy and owned by the user
 * - Safe idle cleanup, bounded tab count, and quota-aware scheduling
 * - Honest Cloudflare Workers Free limits (10 min/day, 3 concurrent browsers)
 */

import type { Browser, BrowserWorker, Page } from "@cloudflare/puppeteer";
import {
  BROWSER_FREE_DAILY_MS,
  BROWSER_FREE_MAX_CONCURRENT,
  BROWSER_IDLE_CLOSE_MS,
  BROWSER_KEEP_ALIVE_DEFAULT_MS,
  BROWSER_MAX_TABS,
  type BrowserTabInfo,
} from "../lib/browser.ts";
import {
  isAllowedRequestMethodForOrigin,
  validateBrowserUrl,
} from "./browser-security.ts";
import {
  cleanupExpiredPersistedSessions,
  getBrowserPersistenceMode,
  loadBrowserSession,
  readPersistedBrowserUsage,
  recordPersistedBrowserUsage,
  saveBrowserSession,
} from "./browser-store.ts";
import { Problem } from "./security.ts";

export interface ManagedTab {
  tabId: string;
  page: Page;
  url: string;
  title: string;
  createdAt: number;
}

export interface ManagedBrowserSession {
  sessionId: string;
  cfSessionId?: string;
  userId: string;
  browser: Browser;
  tabs: Map<string, ManagedTab>;
  activeTabId: string;
  nextTabNum: number;
  createdAt: number;
  lastUsedAt: number;
  keepAliveMs: number;
  dynamicJs: boolean;
  maxRequestsPerPage: number;
  closed: boolean;
  totalActions: number;
  sessionLaunchMs?: number;
  lastDialog?: { type: string; message: string; dismissedAt: number };
}

export interface BrowserUsageSnapshot {
  dayKey: string;
  usedMs: number;
  dailyLimitMs: number;
  remainingMs: number;
  activeSessions: number;
  maxConcurrent: number;
  bindingAvailable: boolean;
  enabled: boolean;
  cfLimits?: {
    activeSessions?: number;
    maxConcurrentSessions?: number;
    allowedBrowserAcquisitions?: number;
  };
  note: string;
}

// Per-isolate registry (strictly keyed by sessionId with userId ownership check).
const SESSIONS = new Map<string, ManagedBrowserSession>();
const DAILY_USAGE = { dayKey: "", usedMs: 0 };
const MAX_LOCAL_SESSIONS = BROWSER_FREE_MAX_CONCURRENT;
const ALLOWED_RESOURCE_TYPES = new Set([
  "document",
  "stylesheet",
  "image",
  "font",
  "script",
  "xhr",
  "fetch",
]);

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function recordUsageMs(ms: number, now = Date.now()) {
  const key = utcDayKey(now);
  if (DAILY_USAGE.dayKey !== key) {
    DAILY_USAGE.dayKey = key;
    DAILY_USAGE.usedMs = 0;
  }
  DAILY_USAGE.usedMs += Math.max(0, Math.floor(ms));
}

function getDailyUsedMs(now = Date.now()): number {
  const key = utcDayKey(now);
  if (DAILY_USAGE.dayKey !== key) {
    DAILY_USAGE.dayKey = key;
    DAILY_USAGE.usedMs = 0;
  }
  return DAILY_USAGE.usedMs;
}

export function resetBrowserSessionStateForTests() {
  SESSIONS.clear();
  DAILY_USAGE.dayKey = "";
  DAILY_USAGE.usedMs = 0;
}

export function isBrowserEnabled(): boolean {
  return process.env.ORIVELO_BROWSER_FREE === "1";
}

export async function getBrowserBinding(): Promise<BrowserWorker | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const env = getCloudflareContext().env as {
      ORIVELO_BROWSER?: BrowserWorker;
    };
    return env?.ORIVELO_BROWSER ?? null;
  } catch {
    return null;
  }
}

export async function getBrowserQuotaSnapshot(options?: {
  binding?: BrowserWorker | null;
}): Promise<BrowserUsageSnapshot> {
  await cleanupIdleSessions();
  const binding =
    options?.binding !== undefined ? options.binding : await getBrowserBinding();
  const usedMs = Math.max(
    getDailyUsedMs(),
    await readPersistedBrowserUsage(utcDayKey()),
  );
  const snapshot: BrowserUsageSnapshot & { persistence: string } = {
    dayKey: utcDayKey(),
    usedMs,
    dailyLimitMs: BROWSER_FREE_DAILY_MS,
    remainingMs: Math.max(0, BROWSER_FREE_DAILY_MS - usedMs),
    activeSessions: [...SESSIONS.values()].filter((s) => !s.closed).length,
    maxConcurrent: BROWSER_FREE_MAX_CONCURRENT,
    bindingAvailable: Boolean(binding),
    enabled: isBrowserEnabled(),
    persistence: getBrowserPersistenceMode(),
    note: "Cloudflare Workers Free Browser Run limits apply (10 min/day, 3 concurrent browsers). Paid overage is never activated automatically.",
  };
  if (binding && isBrowserEnabled()) {
    try {
      const { limits } = await import("@cloudflare/puppeteer");
      const raw = await limits(binding);
      if (raw && typeof raw === "object") {
        const rec = raw as {
          activeSessions?: Array<unknown>;
          maxConcurrentSessions?: number;
          allowedBrowserAcquisitions?: number;
        };
        snapshot.cfLimits = {
          activeSessions: Array.isArray(rec.activeSessions)
            ? rec.activeSessions.length
            : undefined,
          maxConcurrentSessions:
            typeof rec.maxConcurrentSessions === "number"
              ? rec.maxConcurrentSessions
              : undefined,
          allowedBrowserAcquisitions:
            typeof rec.allowedBrowserAcquisitions === "number"
              ? rec.allowedBrowserAcquisitions
              : undefined,
        };
      }
    } catch {
      // Limits check is advisory; proceed with local quota tracking.
    }
  }
  return snapshot;
}

const CONFIGURED_PAGES = new WeakSet<Page>();
const MAX_TOTAL_SESSION_REQUESTS = 280;

/**
 * Installs SSRF-safe request interception on a real Chromium page.
 * Allows JavaScript and dynamic XHR/fetch for legitimate public sites while
 * blocking private/internal endpoints, dangerous schemes, and excessive traffic.
 * Resets per-navigation request count on main-frame document navigations so
 * reused sessions keep working smoothly across multiple pages.
 */
export async function configureSafePage(
  page: Page,
  options: { dynamicJs?: boolean; maxRequests?: number } = {},
) {
  if (CONFIGURED_PAGES.has(page)) return;
  CONFIGURED_PAGES.add(page);
  const dynamicJs = options.dynamicJs ?? true;
  const maxRequestsPerNav = options.maxRequests ?? 80;
  await page.setViewport({ width: 1024, height: 680 });
  await page.setJavaScriptEnabled(dynamicJs);
  await page.setRequestInterception(true);

  let navRequestCount = 0;
  let totalRequestCount = 0;
  page.on("request", (req) => {
    try {
      const url = req.url();
      const method = req.method().toUpperCase();
      const resourceType = req.resourceType();

      if (resourceType === "document" && req.isNavigationRequest()) {
        const isMain = typeof req.frame === "function" && req.frame() === page.mainFrame();
        if (isMain) navRequestCount = 0;
      }

      navRequestCount += 1;
      totalRequestCount += 1;

      if (url === "about:blank") {
        void req.continue().catch(() => {});
        return;
      }

      if (navRequestCount > maxRequestsPerNav || totalRequestCount > MAX_TOTAL_SESSION_REQUESTS) {
        void req.abort("blockedbyclient").catch(() => {});
        return;
      }

      if (!ALLOWED_RESOURCE_TYPES.has(resourceType)) {
        void req.abort("blockedbyclient").catch(() => {});
        return;
      }

      if (!["GET", "HEAD", "POST", "OPTIONS"].includes(method)) {
        void req.abort("blockedbyclient").catch(() => {});
        return;
      }

      // Block cross-origin POST exfiltration from malicious page scripts.
      if (method === "POST") {
        const currentPageUrl = safePageUrl(page);
        if (
          currentPageUrl !== "about:blank" &&
          !isAllowedRequestMethodForOrigin(method, url, currentPageUrl)
        ) {
          void req.abort("accessdenied").catch(() => {});
          return;
        }
      }

      const check = validateBrowserUrl(url);
      if (!check.ok) {
        void req.abort("accessdenied").catch(() => {});
        return;
      }

      // Validate every hop in redirect chain when available.
      const chain = typeof req.redirectChain === "function" ? req.redirectChain() : [];
      if (chain.length > 5) {
        void req.abort("failed").catch(() => {});
        return;
      }
      for (const hop of chain) {
        if (!validateBrowserUrl(hop.url()).ok) {
          void req.abort("accessdenied").catch(() => {});
          return;
        }
      }

      void req.continue().catch(() => {});
    } catch {
      void req.abort("failed").catch(() => {});
    }
  });

  // Secondary defense: revert main-frame navigations to unsafe destinations
  // (e.g., meta refresh or history pushes bypassing interception).
  page.on("framenavigated", (frame) => {
    try {
      const fUrl = frame.url();
      if (!fUrl || fUrl === "about:blank") return;
      if (frame === page.mainFrame() && !validateBrowserUrl(fUrl).ok) {
        void page.goto("about:blank").catch(() => {});
      }
    } catch {
      // Frame may already be detached.
    }
  });

  // Safe dialog guard: prevent native alert/confirm/prompt/beforeunload from hanging
  // headless Chromium. Always DISMISS confirm/prompt/beforeunload so consequential
  // browser actions are never accidentally accepted.
  page.on("dialog", (dialog) => {
    try {
      const kind = typeof dialog.type === "function" ? dialog.type() : "alert";
      const msg = typeof dialog.message === "function" ? dialog.message().slice(0, 140) : "";
      for (const s of SESSIONS.values()) {
        for (const t of s.tabs.values()) {
          if (t.page === page) {
            s.lastDialog = { type: kind, message: msg, dismissedAt: Date.now() };
            break;
          }
        }
      }
      if (kind === "alert" && typeof dialog.accept === "function") {
        void dialog.accept().catch(() => {});
      } else if (typeof dialog.dismiss === "function") {
        void dialog.dismiss().catch(() => {});
      }
    } catch {
      // Dialog may already be closed.
    }
  });
}

function registerTab(session: ManagedBrowserSession, page: Page): ManagedTab {
  const tabId = `t${session.nextTabNum++}`;
  const tab: ManagedTab = {
    tabId,
    page,
    url: safePageUrl(page),
    title: "",
    createdAt: Date.now(),
  };
  session.tabs.set(tabId, tab);
  session.activeTabId = tabId;
  return tab;
}

export function safePageUrl(page: Page): string {
  try {
    return page.url() || "about:blank";
  } catch {
    return "about:blank";
  }
}

export function getActiveTab(session: ManagedBrowserSession): ManagedTab {
  const active = session.tabs.get(session.activeTabId);
  if (active) return active;
  const first = session.tabs.values().next().value;
  if (!first) throw new Problem(409, "No open browser tab in this session.");
  session.activeTabId = first.tabId;
  return first;
}

export function listSessionTabs(session: ManagedBrowserSession): BrowserTabInfo[] {
  const out: BrowserTabInfo[] = [];
  for (const tab of session.tabs.values()) {
    out.push({
      tabId: tab.tabId,
      url: safePageUrl(tab.page) || tab.url,
      title: tab.title,
      active: tab.tabId === session.activeTabId,
    });
  }
  return out;
}

export async function openManagedTab(
  session: ManagedBrowserSession,
  initialUrl?: string,
): Promise<ManagedTab> {
  if (session.tabs.size >= BROWSER_MAX_TABS) {
    throw new Problem(
      429,
      `Maximum of ${BROWSER_MAX_TABS} open tabs per browser session reached.`,
    );
  }
  const page = await session.browser.newPage();
  await configureSafePage(page, {
    dynamicJs: session.dynamicJs,
    maxRequests: session.maxRequestsPerPage,
  });
  const tab = registerTab(session, page);
  if (initialUrl) {
    const check = validateBrowserUrl(initialUrl);
    if (!check.ok) {
      await closeManagedTab(session, tab.tabId).catch(() => {});
      throw new Problem(403, `Blocked URL: ${check.reason}`, {
        code: "ssrf_blocked",
      });
    }
    const resp = await page.goto(check.url, {
      waitUntil: "domcontentloaded",
      timeout: 12_000,
    });
    tab.url = safePageUrl(page);
    if (!validateBrowserUrl(tab.url).ok) {
      await closeManagedTab(session, tab.tabId).catch(() => {});
      throw new Problem(403, "Redirect destination blocked by SSRF protection.", {
        code: "ssrf_blocked",
      });
    }
    if (resp && resp.status() >= 400) {
      tab.title = `HTTP ${resp.status()}`;
    } else {
      tab.title = await page.title().catch(() => "");
    }
  }
  session.lastUsedAt = Date.now();
  return tab;
}

export async function switchManagedTab(
  session: ManagedBrowserSession,
  tabId: string,
): Promise<ManagedTab> {
  const tab = session.tabs.get(tabId);
  if (!tab) {
    throw new Problem(404, `Tab "${tabId}" does not exist in this session.`);
  }
  await tab.page.bringToFront().catch(() => {});
  session.activeTabId = tabId;
  session.lastUsedAt = Date.now();
  return tab;
}

export async function closeManagedTab(
  session: ManagedBrowserSession,
  tabId?: string,
): Promise<{ closedTabId: string; remainingTabs: number }> {
  const targetId = tabId ?? session.activeTabId;
  const tab = session.tabs.get(targetId);
  if (!tab) {
    throw new Problem(404, `Tab "${targetId}" not found.`);
  }
  if (session.tabs.size <= 1) {
    throw new Problem(400, "Cannot close the last remaining tab in a session.");
  }
  await tab.page.close().catch(() => {});
  session.tabs.delete(targetId);
  if (session.activeTabId === targetId) {
    const next = session.tabs.values().next().value;
    if (next) {
      session.activeTabId = next.tabId;
      await next.page.bringToFront().catch(() => {});
    }
  }
  session.lastUsedAt = Date.now();
  return { closedTabId: targetId, remainingTabs: session.tabs.size };
}

/**
 * Returns an owned active session for a user, throwing 403 on cross-user access.
 */
export function getOwnedBrowserSession(
  userId: string,
  sessionId: string,
): ManagedBrowserSession | null {
  const session = SESSIONS.get(sessionId);
  if (!session || session.closed) return null;
  if (session.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser session.");
  }
  return session;
}

export function listUserBrowserSessions(userId: string) {
  return [...SESSIONS.values()]
    .filter((s) => s.userId === userId && !s.closed)
    .map((s) => ({
      sessionId: s.sessionId,
      activeTabId: s.activeTabId,
      tabs: listSessionTabs(s),
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      totalActions: s.totalActions,
    }));
}

/**
 * Closes and removes all idle sessions across the isolate to protect
 * Cloudflare Workers Free concurrency & daily minute quotas.
 */
export async function cleanupIdleSessions(maxIdleMs = BROWSER_IDLE_CLOSE_MS) {
  const now = Date.now();
  const stale = [...SESSIONS.values()].filter(
    (s) => s.closed || now - s.lastUsedAt > maxIdleMs,
  );
  await Promise.all([
    ...stale.map((s) => closeBrowserSessionInternal(s).catch(() => {})),
    cleanupExpiredPersistedSessions().catch(() => 0),
  ]);
}

async function persistSessionSnapshot(
  session: ManagedBrowserSession,
  status: "active" | "paused" | "closed",
) {
  const nowIso = new Date().toISOString();
  await saveBrowserSession({
    sessionId: session.sessionId,
    userId: session.userId,
    cfSessionId: session.cfSessionId,
    status,
    activeTabId: session.activeTabId,
    tabs: listSessionTabs(session),
    totalActions: session.totalActions,
    keepAliveMs: session.keepAliveMs,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    lastUsedAt: new Date(session.lastUsedAt).toISOString(),
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: nowIso,
  }).catch(() => {});
}

async function closeBrowserSessionInternal(session: ManagedBrowserSession) {
  if (session.closed) {
    SESSIONS.delete(session.sessionId);
    return;
  }
  session.closed = true;
  SESSIONS.delete(session.sessionId);
  const activeMs = Math.max(0, Date.now() - session.createdAt);
  const cappedMs = Math.min(activeMs, 5 * 60 * 1000);
  recordUsageMs(cappedMs);
  await recordPersistedBrowserUsage(utcDayKey(), cappedMs, false).catch(() => {});
  await persistSessionSnapshot(session, "closed");
  await Promise.allSettled([
    ...[...session.tabs.values()].map((tab) => tab.page.close()),
  ]);
  session.tabs.clear();
  await Promise.race([
    session.browser.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
}

export async function disconnectBrowserSession(
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const session = SESSIONS.get(sessionId);
  if (!session) return false;
  if (session.userId !== userId) {
    throw new Problem(403, "Cannot disconnect another user's browser session.");
  }
  const disconnectable = session.browser as unknown as {
    disconnect?: () => Promise<void> | void;
  };
  // Only detach if session has a reconnectable Cloudflare sessionId;
  // otherwise close cleanly to avoid leaking quota-counted browser instances.
  if (!session.cfSessionId || typeof disconnectable.disconnect !== "function") {
    await closeBrowserSessionInternal(session);
    return true;
  }
  await persistSessionSnapshot(session, "paused");
  SESSIONS.delete(session.sessionId);
  try {
    await disconnectable.disconnect();
  } catch {
    await session.browser.close().catch(() => {});
  }
  return true;
}

export async function closeBrowserSession(
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const session = SESSIONS.get(sessionId);
  if (!session) {
    const persisted = await loadBrowserSession(userId, sessionId).catch((err) => {
      if (err instanceof Problem) throw err;
      return null;
    });
    if (!persisted) return false;
    await saveBrowserSession({
      ...persisted,
      status: "closed",
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: new Date().toISOString(),
    }).catch(() => {});
    return true;
  }
  if (session.userId !== userId) {
    throw new Problem(403, "Cannot close another user's browser session.");
  }
  await closeBrowserSessionInternal(session);
  return true;
}

export async function createOrRestoreBrowserSession(
  userId: string,
  options: {
    sessionId?: string;
    cfSessionId?: string;
    dynamicJs?: boolean;
    keepAliveMs?: number;
    maxRequestsPerPage?: number;
    signal?: AbortSignal;
    binding?: BrowserWorker | null;
    launcher?: {
      launch: (
        binding: BrowserWorker,
        opts: Record<string, unknown>,
      ) => Promise<Browser>;
      connect?: (binding: BrowserWorker, cfSessionId: string) => Promise<Browser>;
    };
  } = {},
): Promise<ManagedBrowserSession> {
  if (!userId) throw new Problem(401, "User identity required for browser session.");
  options.signal?.throwIfAborted();
  await cleanupIdleSessions();

  // 1. Reuse healthy owned in-memory session when requested.
  if (options.sessionId) {
    const existing = getOwnedBrowserSession(userId, options.sessionId);
    if (existing) {
      try {
        const connected = existing.browser.connected;
        if (connected) {
          existing.lastUsedAt = Date.now();
          return existing;
        }
      } catch {
        await closeBrowserSessionInternal(existing).catch(() => {});
      }
    }
  }

  // 1b. Look up persisted session metadata to recover `cfSessionId` across isolate restarts.
  if (options.sessionId && !options.cfSessionId) {
    const persisted = await loadBrowserSession(userId, options.sessionId).catch((err) => {
      if (err instanceof Problem) throw err;
      return null;
    });
    if (persisted && persisted.status !== "closed" && persisted.status !== "expired") {
      options = { ...options, cfSessionId: persisted.cfSessionId };
    }
  }

  // 2. Enforce free-tier daily budget (persisted across isolates) and concurrency ceiling.
  const usedMsToday = Math.max(
    getDailyUsedMs(),
    await readPersistedBrowserUsage(utcDayKey()),
  );
  if (usedMsToday >= BROWSER_FREE_DAILY_MS) {
    throw new Problem(
      429,
      "Daily free-tier Browser Run budget reached (10 minutes/day). Try lightweight extraction or web search, or retry after 00:00 UTC.",
      { code: "browser_quota_exhausted" },
    );
  }

  if (!options.launcher && !isBrowserEnabled()) {
    throw new Problem(
      503,
      "Interactive cloud browser is disabled. Set ORIVELO_BROWSER_FREE=1 to enable Cloudflare Browser Run.",
      { code: "browser_disabled" },
    );
  }

  const binding =
    options.binding !== undefined ? options.binding : await getBrowserBinding();
  if (!options.launcher && !binding) {
    throw new Problem(503, "Cloudflare Browser Run binding (ORIVELO_BROWSER) unavailable.", {
      code: "browser_binding_missing",
    });
  }

  // Evict oldest idle session for the same user if at capacity.
  if (SESSIONS.size >= MAX_LOCAL_SESSIONS) {
    const sameUserOldest = [...SESSIONS.values()]
      .filter((s) => s.userId === userId)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (sameUserOldest) {
      await closeBrowserSessionInternal(sameUserOldest).catch(() => {});
    } else {
      throw new Problem(
        429,
        "All free-tier concurrent browser slots are busy (max 3). Please retry shortly.",
        { code: "browser_concurrency_limit" },
      );
    }
  }

  const keepAliveMs = Math.max(
    30_000,
    Math.min(300_000, options.keepAliveMs ?? BROWSER_KEEP_ALIVE_DEFAULT_MS),
  );
  const puppeteerMod = options.launcher ? null : await import("@cloudflare/puppeteer");

  const launchStartedAt = Date.now();
  let browser: Browser;
  let cfSessionId: string | undefined;

  // 3. Attempt safe restoration of an existing Cloudflare session ID when supplied.
  if (options.cfSessionId && (options.launcher?.connect || puppeteerMod?.connect)) {
    try {
      const connectFn = options.launcher?.connect ?? puppeteerMod!.connect;
      browser = await connectFn(binding!, options.cfSessionId);
      cfSessionId = options.cfSessionId;
    } catch {
      const launchFn = options.launcher?.launch ?? puppeteerMod!.launch;
      browser = await launchFn(binding!, { keep_alive: keepAliveMs });
      cfSessionId = readCfSessionId(browser);
    }
  } else {
    const launchFn = options.launcher?.launch ?? puppeteerMod!.launch;
    browser = await launchFn(binding!, { keep_alive: keepAliveMs });
    cfSessionId = readCfSessionId(browser);
  }

  const session: ManagedBrowserSession = {
    sessionId: options.sessionId ?? crypto.randomUUID(),
    cfSessionId,
    userId,
    browser,
    tabs: new Map(),
    activeTabId: "",
    nextTabNum: 1,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    keepAliveMs,
    dynamicJs: options.dynamicJs ?? true,
    maxRequestsPerPage: options.maxRequestsPerPage ?? 80,
    closed: false,
    totalActions: 0,
    sessionLaunchMs: Date.now() - launchStartedAt,
  };

  try {
    const existingPages = await browser.pages().catch(() => []);
    if (existingPages.length > 0) {
      for (const page of existingPages.slice(0, BROWSER_MAX_TABS)) {
        await configureSafePage(page, {
          dynamicJs: session.dynamicJs,
          maxRequests: session.maxRequestsPerPage,
        });
        registerTab(session, page);
      }
    } else {
      await openManagedTab(session);
    }
  } catch (err) {
    await closeBrowserSessionInternal(session).catch(() => {});
    throw err;
  }

  SESSIONS.set(session.sessionId, session);
  await recordPersistedBrowserUsage(utcDayKey(), 0, true).catch(() => {});
  await persistSessionSnapshot(session, "active");
  return session;
}

function readCfSessionId(browser: Browser): string | undefined {
  try {
    const maybe = browser as unknown as { sessionId?: () => string | undefined };
    if (typeof maybe.sessionId === "function") return maybe.sessionId();
  } catch {
    // Not exposed on all browser implementations.
  }
  return undefined;
}
