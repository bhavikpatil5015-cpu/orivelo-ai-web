/**
 * Orivelo AI — Unified Validated Browser Action Engine
 *
 * Executes typed, Zod-validated browser actions against a real managed
 * Cloudflare Browser Run session with:
 * - Pre-action SSRF validation & sensitive-action approval gating
 * - Auth / CAPTCHA / MFA user-intervention detection (never bypassed)
 * - Stale element reference recovery
 * - Post-action state verification (never claims success without checking)
 */

import type { Page } from "@cloudflare/puppeteer";
import {
  BROWSER_APPROVAL_TTL_MS,
  browserActionSchema,
  classifySensitiveAction,
  detectPageError,
  detectUserIntervention,
  isConsequentialAction,
  sanitizeUrlCandidate,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserActionStrategy,
  type BrowserObservation,
  type BrowserStateDiff,
} from "../lib/browser.ts";
import {
  redactSensitiveUrl,
  stripPromptNoise,
  validateBrowserUrl,
} from "./browser-security.ts";
import { captureBoundedScreenshot, observePage } from "./browser-observer.ts";
import {
  closeManagedTab,
  getActiveTab,
  openManagedTab,
  safePageUrl,
  switchManagedTab,
  type ManagedBrowserSession,
} from "./browser-session.ts";
import { Problem } from "./security.ts";

export interface ExecuteBrowserActionOptions {
  signal: AbortSignal;
  approvedActionId?: string;
  captureScreenshot?: boolean;
  lastObservation?: BrowserObservation;
  bypassSensitiveGate?: boolean;
  observeFn?: typeof observePage;
}

/**
 * Compares before-and-after observations so the agent can detect silent no-ops,
 * loading transitions, redirects, or partial state changes honestly.
 */
export function compareObservations(
  before: BrowserObservation | undefined,
  after: BrowserObservation,
): BrowserStateDiff {
  if (!before) {
    return {
      urlChanged: after.url !== "about:blank",
      titleChanged: Boolean(after.title),
      scrollChanged: after.scrollY > 0,
      textDeltaChars: after.visibleText.length,
      elementCountDelta: after.interactiveElements.length,
      becameLoading: Boolean(after.pageIntel?.isLoading),
      summary: `Initial state loaded: ${after.title || after.url}`,
    };
  }
  const urlChanged = before.url !== after.url;
  const titleChanged = before.title !== after.title;
  const scrollChanged = Math.abs(before.scrollY - after.scrollY) > 10;
  const textDeltaChars = after.visibleText.length - before.visibleText.length;
  const elementCountDelta =
    after.interactiveElements.length - before.interactiveElements.length;
  const becameLoading = Boolean(
    after.pageIntel?.isLoading && !before.pageIntel?.isLoading,
  );
  const dialogChanged =
    Boolean(after.pageIntel?.hasDialogs) !== Boolean(before.pageIntel?.hasDialogs);
  const parts: string[] = [];
  if (urlChanged) parts.push("URL changed");
  if (titleChanged) parts.push("title changed");
  if (dialogChanged) parts.push(after.pageIntel?.hasDialogs ? "dialog opened" : "dialog closed");
  if (scrollChanged) parts.push(`scrolled ${before.scrollY}→${after.scrollY}px`);
  if (Math.abs(textDeltaChars) >= 20) {
    parts.push(`text ${textDeltaChars > 0 ? "+" : ""}${textDeltaChars} chars`);
  }
  if (becameLoading) parts.push("page entered loading state");
  return {
    urlChanged,
    titleChanged,
    scrollChanged,
    textDeltaChars,
    elementCountDelta,
    becameLoading,
    dialogChanged,
    summary: parts.length ? parts.join(", ") : "No observable page state change",
  };
}

function makePendingApproval(
  action: BrowserAction,
  reason: string,
  url: string,
) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    action,
    reason,
    url: redactSensitiveUrl(url),
    createdAt: now,
    expiresAt: now + BROWSER_APPROVAL_TTL_MS,
  };
}

async function readLiveElementInfo(
  page: Page,
  selector: string,
): Promise<{
  tag: string;
  type?: string;
  name?: string;
  text: string;
  href?: string;
  disabled?: boolean;
  isPassword?: boolean;
  inSensitiveForm?: boolean;
  isOccluded?: boolean;
  overlayHint?: string;
  inDeepRoot?: boolean;
  cx?: number;
  cy?: number;
} | null> {
  return page
    .evaluate((sel: string) => {
      const findDeep = (
        root: Document | ShadowRoot,
        inShadow: boolean,
        offsetX = 0,
        offsetY = 0,
      ): { el: Element; inDeepRoot: boolean; offsetX: number; offsetY: number } | null => {
        const direct = root.querySelector(sel);
        if (direct) return { el: direct, inDeepRoot: inShadow, offsetX, offsetY };
        for (const el of Array.from(root.querySelectorAll("*"))) {
          if (el.shadowRoot) {
            const hit = findDeep(el.shadowRoot, true, offsetX, offsetY);
            if (hit) return hit;
          }
        }
        return null;
      };
      let found = findDeep(document, false);
      if (!found) {
        for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
          try {
            if (iframe.contentDocument) {
              const iRect = iframe.getBoundingClientRect();
              const hit = findDeep(iframe.contentDocument, true, iRect.left, iRect.top);
              if (hit) {
                found = { ...hit, inDeepRoot: true };
                break;
              }
            }
          } catch {
            // Cross-origin iframe
          }
        }
      }
      if (!found) return null;
      const el = found.el;
      if (typeof (el as HTMLElement).scrollIntoView === "function") {
        (el as HTMLElement).scrollIntoView({ block: "center", inline: "nearest" });
      }
      const rect = el.getBoundingClientRect();
      const cx = Math.max(1, Math.min(window.innerWidth - 1, rect.left + found.offsetX + rect.width / 2));
      const cy = Math.max(1, Math.min(window.innerHeight - 1, rect.top + found.offsetY + rect.height / 2));
      let isOccluded = false;
      let overlayHint: string | undefined;
      if (rect.width > 1 && rect.height > 1 && !found.inDeepRoot && el.ownerDocument === document) {
        const top = document.elementFromPoint(cx, cy);
        if (top && top !== el && !el.contains(top) && !top.contains(el)) {
          isOccluded = true;
          overlayHint = top.tagName.toLowerCase();
        }
      }
      const input = el instanceof HTMLInputElement ? el : null;
      const form = el.closest?.("form");
      const inSensitiveForm = Boolean(
        form?.querySelector(
          'input[type="password"], input[autocomplete*="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i], input[name*="iban" i]',
        ),
      );
      return {
        tag: el.tagName.toLowerCase(),
        type: input?.type,
        name:
          el.getAttribute("name") ||
          el.getAttribute("id") ||
          el.getAttribute("autocomplete") ||
          undefined,
        text: (
          (el as HTMLElement).innerText ||
          el.getAttribute("aria-label") ||
          input?.value ||
          el.getAttribute("title") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80),
        href: el instanceof HTMLAnchorElement ? el.href : undefined,
        disabled: Boolean(
          (el as HTMLInputElement).disabled || el.getAttribute("aria-disabled") === "true",
        ),
        isPassword: Boolean(input && input.type === "password"),
        inSensitiveForm,
        isOccluded,
        overlayHint,
        inDeepRoot: found.inDeepRoot,
        cx: Math.round(cx),
        cy: Math.round(cy),
      };
    }, selector)
    .catch(() => null);
}

async function verifyAfterUrlSafe(page: Page): Promise<boolean> {
  const current = safePageUrl(page);
  if (!current || current === "about:blank") return true;
  if (validateBrowserUrl(current).ok) return true;
  await page.goBack().catch(() => page.goto("about:blank").catch(() => {}));
  const reverted = safePageUrl(page);
  if (reverted !== "about:blank" && !validateBrowserUrl(reverted).ok) {
    await page.goto("about:blank").catch(() => {});
  }
  return false;
}

/**
 * Maps normalized (0..1000) or raw pixel visual coordinates safely inside
 * the active Chromium viewport bounds.
 */
export function mapVisualCoordinates(
  x: number,
  y: number,
  normalized: boolean | undefined,
  viewportWidth = 1024,
  viewportHeight = 680,
): { px: number; py: number } {
  const w = Math.max(100, viewportWidth);
  const h = Math.max(100, viewportHeight);
  const rawX = normalized ? (x / 1000) * w : x;
  const rawY = normalized ? (y / 1000) * h : y;
  return {
    px: Math.max(1, Math.min(w - 1, Math.round(rawX))),
    py: Math.max(1, Math.min(h - 1, Math.round(rawY))),
  };
}

async function resolveElementSelector(
  page: Page,
  target: { ref?: string; selector?: string; text?: string; role?: string },
): Promise<{
  selector: string;
  exists: boolean;
  strategyUsed: BrowserActionStrategy;
  staleRecovered?: boolean;
}> {
  if (target.ref) {
    const refSel = `[data-orivelo-ref="${target.ref}"]`;
    const found = await page.$(refSel).catch(() => null);
    if (found) return { selector: refSel, exists: true, strategyUsed: "ref" };
    // Pierce open Shadow DOM / same-origin iframes where `page.$` misses.
    const deepFound = await page
      .evaluate((sel: string) => {
        const findDeep = (root: Document | ShadowRoot): boolean => {
          if (root.querySelector(sel)) return true;
          for (const el of Array.from(root.querySelectorAll("*"))) {
            if (el.shadowRoot && findDeep(el.shadowRoot)) return true;
          }
          return false;
        };
        if (findDeep(document)) return true;
        for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
          try {
            if (iframe.contentDocument && findDeep(iframe.contentDocument)) return true;
          } catch {
            // Cross-origin iframe
          }
        }
        return false;
      }, refSel)
      .catch(() => false);
    if (deepFound) return { selector: refSel, exists: true, strategyUsed: "ref" };
  }
  if (target.selector) {
    // Reject obvious script injection patterns inside selector strings.
    if (/[<>]/.test(target.selector)) {
      throw new Problem(400, "Invalid CSS selector.");
    }
    const found = await page.$(target.selector).catch(() => null);
    if (found) {
      return { selector: target.selector, exists: true, strategyUsed: "selector" };
    }
  }
  if (target.text || target.role) {
    const matched = await page
      .evaluate((label: string, expectedRole: string) => {
        const lower = label.toLowerCase();
        const roleLower = expectedRole.toLowerCase();
        const query =
          "a, button, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='option'], input[type='submit'], input[type='button']";
        const nodes: Element[] = [];
        const walk = (root: Document | ShadowRoot, depth: number) => {
          if (depth > 4) return;
          root.querySelectorAll(query).forEach((n) => nodes.push(n));
          root.querySelectorAll("*").forEach((el) => {
            if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
          });
        };
        walk(document, 0);
        const match = nodes.find((n) => {
          if (roleLower) {
            const actualRole = (
              n.getAttribute("role") ||
              (n.tagName.toLowerCase() === "a" ? "link" : n.tagName.toLowerCase())
            ).toLowerCase();
            if (actualRole !== roleLower) return false;
          }
          if (!lower) return true;
          const t = (
            (n as HTMLElement).innerText ||
            n.getAttribute("aria-label") ||
            (n as HTMLInputElement).value ||
            n.getAttribute("title") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return t === lower || (lower.length >= 3 && t.includes(lower));
        });
        if (!match) return false;
        document
          .querySelectorAll("[data-orivelo-target]")
          .forEach((el) => el.removeAttribute("data-orivelo-target"));
        match.setAttribute("data-orivelo-target", "1");
        return true;
      }, target.text ?? "", target.role ?? "")
      .catch(() => false);
    if (matched) {
      return {
        selector: '[data-orivelo-target="1"]',
        exists: true,
        strategyUsed: "semantic",
        staleRecovered: Boolean(target.ref),
      };
    }
  }
  return { selector: "", exists: false, strategyUsed: "semantic" };
}

export async function executeBrowserAction(
  session: ManagedBrowserSession,
  rawAction: BrowserAction,
  options: ExecuteBrowserActionOptions,
): Promise<BrowserActionResult> {
  const started = Date.now();
  options.signal.throwIfAborted();
  const action = browserActionSchema.parse(rawAction);
  const observe = options.observeFn ?? observePage;
  const tab = getActiveTab(session);
  let page = tab.page;
  const beforeUrl = safePageUrl(page);
  const dialogBeforeAt = session.lastDialog?.dismissedAt ?? 0;

  const finish = (
    partial: Omit<BrowserActionResult, "action" | "beforeUrl" | "durationMs">,
  ): BrowserActionResult => {
    const newDialog =
      session.lastDialog && session.lastDialog.dismissedAt > dialogBeforeAt
        ? `${session.lastDialog.type}: ${stripPromptNoise(session.lastDialog.message, 100)}`
        : undefined;
    const isSessionExpired =
      partial.intervention?.kind === "auth_required" &&
      (Boolean(
        partial.observation?.visibleText &&
          /\b(?:session\s+expired|signed\s+out|please\s+sign\s+in\s+again|log\s+in\s+again)\b/i.test(
            partial.observation.visibleText.slice(0, 1200),
          ),
      ) ||
        (beforeUrl !== "about:blank" &&
          !/\/(?:login|signin|sign-in|auth)\b/i.test(beforeUrl) &&
          /\/(?:login|signin|sign-in|auth)\b/i.test(partial.afterUrl)));
    return {
      action,
      beforeUrl,
      durationMs: Date.now() - started,
      ...(newDialog ? { dialogDismissed: newDialog } : {}),
      ...(isSessionExpired ? { sessionExpired: true } : {}),
      ...partial,
    };
  };

  // 1. Pre-action URL sanitization & SSRF validation for navigation/tab creation.
  if (action.type === "navigate" || (action.type === "open_tab" && action.url)) {
    const cleaned = sanitizeUrlCandidate(action.url!) ?? action.url!;
    const check = validateBrowserUrl(cleaned);
    if (!check.ok) {
      return finish({
        status: "blocked_ssrf",
        verified: false,
        message: `Navigation blocked: ${check.reason}`,
        afterUrl: beforeUrl,
        stateChanged: false,
      });
    }
    action.url = check.url;
  }

  // 2. Explicit approval gate for sensitive or irreversible actions.
  if (!options.bypassSensitiveGate) {
    const sensitive = classifySensitiveAction(action, options.lastObservation);
    if (sensitive.sensitive) {
      return finish({
        status: "approval_required",
        verified: false,
        message: sensitive.reason,
        afterUrl: redactSensitiveUrl(beforeUrl),
        stateChanged: false,
        pendingApproval: makePendingApproval(action, sensitive.reason, beforeUrl),
      });
    }
  }

  session.lastUsedAt = Date.now();
  session.totalActions += 1;

  try {
    switch (action.type) {
      case "navigate": {
        const valid = validateBrowserUrl(action.url);
        if (!valid.ok) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: `Blocked URL: ${valid.reason}`,
            afterUrl: beforeUrl,
            stateChanged: false,
          });
        }
        const resp = await page.goto(valid.url, {
          waitUntil: "domcontentloaded",
          timeout: 12_000,
        });
        const afterUrl = safePageUrl(page);
        const finalCheck = validateBrowserUrl(afterUrl);
        if (!finalCheck.ok) {
          await page.goto("about:blank").catch(() => {});
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: `Redirect destination blocked: ${finalCheck.reason}`,
            afterUrl: beforeUrl,
            stateChanged: false,
          });
        }
        // Allow brief hydration for JS-rendered SPAs without excessive waiting.
        await page.waitForNetworkIdle({ idleTime: 250, timeout: 1400 }).catch(() => {});
        let obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        // Self-recovery: if page is still showing a transient loading state, wait once more.
        if (obs.pageIntel?.isLoading && obs.visibleText.length < 180) {
          await page.waitForNetworkIdle({ idleTime: 300, timeout: 1800 }).catch(() => {});
          obs = await observe(page, session, {
            includeScreenshot: options.captureScreenshot,
            signal: options.signal,
          });
        }
        const httpStatus = resp?.status() ?? 0;
        const pageError = detectPageError({
          status: httpStatus,
          title: obs.title,
          text: obs.visibleText,
          url: obs.url,
        });
        if (pageError.isError) {
          return finish({
            status: "navigation_failed",
            verified: false,
            message: pageError.message ?? `Page returned HTTP ${httpStatus}.`,
            afterUrl: redactSensitiveUrl(obs.url),
            stateChanged: obs.url !== beforeUrl,
            observation: obs,
          });
        }
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: obs.readyState !== "loading" && obs.url !== "about:blank",
          message: intervention
            ? intervention.message
            : `Navigated to ${obs.title || obs.url}`,
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: obs.url !== beforeUrl || obs.visibleText.length > 0,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "observe": {
        const obs = await observe(page, session, {
          includeScreenshot: action.includeScreenshot ?? options.captureScreenshot,
          includeAccessibility: action.includeAccessibility,
          signal: options.signal,
        });
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          message: intervention ? intervention.message : `Observed ${obs.title || obs.url}`,
          afterUrl: obs.url,
          stateChanged: false,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "click": {
        const resolved = await resolveElementSelector(page, action);
        if (!resolved.exists) {
          const fresh = await observe(page, session, {
            includeScreenshot: options.captureScreenshot,
            signal: options.signal,
          });
          return finish({
            status: "stale_element",
            verified: false,
            message: "Target element was not found or became stale. Refreshed page observation.",
            afterUrl: fresh.url,
            stateChanged: false,
            observation: fresh,
          });
        }

        // Live pre-action DOM check prevents selector-based approval bypass & handles scroll/overlays.
        const liveEl = await readLiveElementInfo(page, resolved.selector);
        if (!options.bypassSensitiveGate && liveEl) {
          const liveCheck = classifySensitiveAction(
            {
              type: "click",
              text: liveEl.text || action.text,
              selector: `${liveEl.name ?? ""} ${liveEl.href ?? ""}`.trim() || undefined,
            },
            options.lastObservation,
          );
          if (liveEl.isPassword || liveCheck.sensitive) {
            const reason = liveEl.isPassword
              ? "Clicking a password field requires your approval."
              : liveCheck.reason;
            return finish({
              status: "approval_required",
              verified: false,
              strategyUsed: resolved.strategyUsed,
              message: reason,
              afterUrl: redactSensitiveUrl(beforeUrl),
              stateChanged: false,
              pendingApproval: makePendingApproval(action, reason, beforeUrl),
            });
          }
        }
        if (liveEl?.isOccluded) {
          const fresh = await observe(page, session, {
            includeScreenshot: options.captureScreenshot,
            signal: options.signal,
          });
          return finish({
            status: "stale_element",
            verified: false,
            strategyUsed: resolved.strategyUsed,
            message: `Target element is covered by an overlay (<${liveEl.overlayHint ?? "overlay"}>). Dismiss it or scroll before retrying.`,
            afterUrl: redactSensitiveUrl(fresh.url),
            stateChanged: false,
            observation: fresh,
          });
        }

        // Prevent target="_blank" links from escaping tab tracking silently.
        await page
          .evaluate((sel: string) => {
            const el = document.querySelector(sel);
            if (el instanceof HTMLAnchorElement) {
              el.removeAttribute("ping");
              el.target = "_self";
            }
          }, resolved.selector)
          .catch(() => {});

        const beforeText = options.lastObservation?.visibleText.slice(0, 300) ?? "";
        const navWait = page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 4000 })
          .catch(() => null);
        if (liveEl?.inDeepRoot && typeof liveEl.cx === "number" && typeof liveEl.cy === "number" && page.mouse?.click) {
          await page.mouse.click(liveEl.cx, liveEl.cy);
        } else {
          try {
            await page.click(resolved.selector);
          } catch (clickErr) {
            if (typeof liveEl?.cx === "number" && typeof liveEl?.cy === "number" && page.mouse?.click) {
              await page.mouse.click(liveEl.cx, liveEl.cy);
            } else {
              throw clickErr;
            }
          }
        }
        await Promise.race([
          navWait,
          new Promise((r) => setTimeout(r, 650)),
        ]);

        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "Click navigated to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }

        const navResult = await Promise.race([
          navWait,
          new Promise<null>((r) => setTimeout(() => r(null), 1)),
        ]);
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const clickPageError = detectPageError({
          status: navResult && typeof navResult.status === "function" ? navResult.status() : 0,
          title: obs.title,
          text: obs.visibleText,
          url: obs.url,
        });
        const diff = compareObservations(options.lastObservation, obs);
        const changed =
          diff.urlChanged ||
          diff.titleChanged ||
          Boolean(diff.dialogChanged) ||
          diff.elementCountDelta !== 0 ||
          Math.abs(diff.textDeltaChars) >= 10 ||
          obs.visibleText.slice(0, 300) !== beforeText;
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention
            ? "user_intervention_required"
            : clickPageError.isError && diff.urlChanged
              ? "navigation_failed"
              : "ok",
          verified: !(clickPageError.isError && diff.urlChanged),
          strategyUsed: resolved.strategyUsed,
          elementIdentityVerified: !resolved.staleRecovered,
          stateDiff: diff,
          message: intervention
            ? intervention.message
            : clickPageError.isError && diff.urlChanged
              ? clickPageError.message ?? "Clicked link led to an error page."
              : changed
                ? `Clicked (${resolved.strategyUsed}) and verified: ${diff.summary}`
                : `Clicked element (${resolved.strategyUsed}; no URL or text change detected).`,
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: changed,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "click_at": {
        let vw = options.lastObservation?.viewportWidth ?? 0;
        let vh = options.lastObservation?.viewportHeight ?? 0;
        if (!vw || !vh) {
          const liveVp = await page
            .evaluate(() => ({
              w: Math.round(window.innerWidth || 1024),
              h: Math.round(window.innerHeight || 680),
            }))
            .catch(() => ({ w: 1024, h: 680 }));
          vw = liveVp.w;
          vh = liveVp.h;
        }
        const { px, py } = mapVisualCoordinates(action.x, action.y, action.normalized, vw, vh);

        // Pre-action visual hit-test: descend into open Shadow DOM & same-origin iframes
        // to enforce sensitive-action gating even when clicking visually/on canvas.
        const hitInfo = await page
          .evaluate((cx: number, cy: number) => {
            let el: Element | null = document.elementFromPoint(cx, cy);
            let depth = 0;
            while (el && depth < 5) {
              depth += 1;
              const sr = el.shadowRoot;
              if (sr && typeof sr.elementFromPoint === "function") {
                const nested = sr.elementFromPoint(cx, cy);
                if (nested && nested !== el) {
                  el = nested;
                  continue;
                }
              }
              if (el instanceof HTMLIFrameElement) {
                try {
                  const iDoc = el.contentDocument;
                  if (iDoc) {
                    const rect = el.getBoundingClientRect();
                    const inside = iDoc.elementFromPoint(cx - rect.left, cy - rect.top);
                    if (inside) {
                      el = inside;
                      continue;
                    }
                  }
                } catch {
                  // Cross-origin iframe
                }
              }
              break;
            }
            if (!el) return null;
            return {
              tag: el.tagName.toLowerCase(),
              name: el.getAttribute("name") || el.getAttribute("autocomplete") || undefined,
              text: ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 80),
              href: el instanceof HTMLAnchorElement ? el.href : undefined,
              isPassword: el instanceof HTMLInputElement && el.type === "password",
            };
          }, px, py)
          .catch(() => null);

        if (!options.bypassSensitiveGate && hitInfo) {
          const check = classifySensitiveAction(
            {
              type: "click",
              text: hitInfo.text || action.description,
              selector: `${hitInfo.name ?? ""} ${hitInfo.href ?? ""}`.trim() || undefined,
            },
            options.lastObservation,
          );
          if (hitInfo.isPassword || check.sensitive) {
            const reason = hitInfo.isPassword
              ? "Visual coordinate click targets a password field and requires approval."
              : check.reason;
            return finish({
              status: "approval_required",
              verified: false,
              strategyUsed: "coords",
              message: reason,
              afterUrl: redactSensitiveUrl(beforeUrl),
              stateChanged: false,
              pendingApproval: makePendingApproval(action, reason, beforeUrl),
            });
          }
        }

        const navWait = page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 4000 })
          .catch(() => null);
        await page.mouse.click(px, py);
        await Promise.race([
          navWait,
          new Promise((r) => setTimeout(r, 650)),
        ]);

        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            strategyUsed: "coords",
            message: "Visual click navigated to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }

        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const diff = compareObservations(options.lastObservation, obs);
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          strategyUsed: "coords",
          elementIdentityVerified: Boolean(hitInfo),
          stateDiff: diff,
          message: intervention
            ? intervention.message
            : `Clicked (${px}, ${py})${hitInfo ? ` on <${hitInfo.tag}>` : ""}: ${diff.summary}`,
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged:
            diff.urlChanged ||
            diff.titleChanged ||
            Boolean(diff.dialogChanged) ||
            diff.elementCountDelta !== 0 ||
            Math.abs(diff.textDeltaChars) >= 10,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "type": {
        const resolved = await resolveElementSelector(page, action);
        if (!resolved.exists) {
          const fresh = await observe(page, session, {
            includeScreenshot: options.captureScreenshot,
            signal: options.signal,
          });
          return finish({
            status: "stale_element",
            verified: false,
            message: "Input field was not found or became stale. Refreshed page observation.",
            afterUrl: redactSensitiveUrl(fresh.url),
            stateChanged: false,
            observation: fresh,
          });
        }
        // Live pre-action DOM check prevents selector-based approval bypass on password/OTP/card inputs!
        const liveField = await readLiveElementInfo(page, resolved.selector);
        if (!options.bypassSensitiveGate && liveField) {
          const fieldHint = `${liveField.name ?? ""} ${liveField.text} ${liveField.type ?? ""}`;
          const isSensitiveField =
            liveField.isPassword ||
            /\b(?:password|passwd|pwd|passcode|pin|otp|2fa|mfa|totp|secret|token|api[_\s-]?key|card[_\s-]?number|cc-|cvv|cvc|iban|routing|ssn|tax\s*id|billing)\b/i.test(
              fieldHint,
            ) ||
            Boolean(action.submit && liveField.inSensitiveForm);
          if (isSensitiveField) {
            const reason = liveField.isPassword
              ? "Entering data into a password field requires your approval."
              : action.submit && liveField.inSensitiveForm
                ? "Submitting a form containing password or payment fields requires your approval."
                : "Entering data into a sensitive credential or payment field requires your approval.";
            return finish({
              status: "approval_required",
              verified: false,
              strategyUsed: resolved.strategyUsed,
              message: reason,
              afterUrl: redactSensitiveUrl(beforeUrl),
              stateChanged: false,
              pendingApproval: makePendingApproval(action, reason, beforeUrl),
            });
          }
        }
        if (liveField?.inDeepRoot) {
          await page
            .evaluate((sel: string) => {
              const findDeep = (root: Document | ShadowRoot): Element | null => {
                const direct = root.querySelector(sel);
                if (direct) return direct;
                for (const el of Array.from(root.querySelectorAll("*"))) {
                  if (el.shadowRoot) {
                    const hit = findDeep(el.shadowRoot);
                    if (hit) return hit;
                  }
                }
                return null;
              };
              let el = findDeep(document);
              if (!el) {
                for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
                  try {
                    if (iframe.contentDocument) {
                      el = findDeep(iframe.contentDocument);
                      if (el) break;
                    }
                  } catch {
                    // Cross-origin iframe
                  }
                }
              }
              if (el && typeof (el as HTMLElement).focus === "function") {
                (el as HTMLElement).focus();
              }
            }, resolved.selector)
            .catch(() => {});
        } else {
          await page.focus(resolved.selector);
        }
        if (action.clear !== false) {
          await page
            .evaluate((sel: string) => {
              const findDeep = (root: Document | ShadowRoot): Element | null => {
                const direct = root.querySelector(sel);
                if (direct) return direct;
                for (const el of Array.from(root.querySelectorAll("*"))) {
                  if (el.shadowRoot) {
                    const hit = findDeep(el.shadowRoot);
                    if (hit) return hit;
                  }
                }
                return null;
              };
              let el = findDeep(document) as
                | HTMLInputElement
                | HTMLTextAreaElement
                | HTMLElement
                | null;
              if (!el) {
                for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
                  try {
                    if (iframe.contentDocument) {
                      el = findDeep(iframe.contentDocument) as HTMLElement | null;
                      if (el) break;
                    }
                  } catch {
                    // Cross-origin iframe
                  }
                }
              }
              if (!el) return;
              if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                const proto =
                  el instanceof HTMLTextAreaElement
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                if (setter) setter.call(el, "");
                else el.value = "";
                el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
                el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
              } else if (el.getAttribute("contenteditable") === "true") {
                el.textContent = "";
                el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
              }
            }, resolved.selector)
            .catch(() => {});
        }
        if (liveField?.inDeepRoot && page.keyboard && typeof page.keyboard.type === "function") {
          await page.keyboard.type(action.text, { delay: 8 });
        } else {
          await page.type(resolved.selector, action.text, { delay: 8 });
        }
        // Verify value length changed without ever leaking raw typed secrets.
        const valueVerified = await page
          .evaluate(
            (sel: string, expectedLen: number) => {
              const findDeep = (root: Document | ShadowRoot): Element | null => {
                const direct = root.querySelector(sel);
                if (direct) return direct;
                for (const el of Array.from(root.querySelectorAll("*"))) {
                  if (el.shadowRoot) {
                    const hit = findDeep(el.shadowRoot);
                    if (hit) return hit;
                  }
                }
                return null;
              };
              let el = findDeep(document) as
                | HTMLInputElement
                | HTMLTextAreaElement
                | HTMLElement
                | null;
              if (!el) {
                for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
                  try {
                    if (iframe.contentDocument) {
                      el = findDeep(iframe.contentDocument) as HTMLElement | null;
                      if (el) break;
                    }
                  } catch {
                    // Cross-origin iframe
                  }
                }
              }
              if (!el) return false;
              const val =
                el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
                  ? el.value
                  : el.textContent ?? "";
              return expectedLen === 0 ? val.length === 0 : val.length >= Math.min(expectedLen, 1);
            },
            resolved.selector,
            action.text.length,
          )
          .catch(() => true);

        if (action.submit) {
          const navWait = page
            .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 4500 })
            .catch(() => null);
          await page.keyboard.press("Enter");
          await Promise.race([
            navWait,
            new Promise((r) => setTimeout(r, 700)),
          ]);
          if (!(await verifyAfterUrlSafe(page))) {
            return finish({
              status: "blocked_ssrf",
              verified: false,
              message: "Form submission navigated to a blocked destination and was reverted.",
              afterUrl: redactSensitiveUrl(safePageUrl(page)),
              stateChanged: false,
            });
          }
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: valueVerified,
          strategyUsed: resolved.strategyUsed,
          elementIdentityVerified: !resolved.staleRecovered,
          message: intervention
            ? intervention.message
            : action.submit
              ? "Entered text and submitted form."
              : valueVerified
                ? `Entered text (${action.text.length} chars) into field.`
                : "Typed into field, but value verification could not confirm change.",
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: valueVerified,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "scroll": {
        const beforeY = await page.evaluate(() => window.scrollY || 0).catch(() => 0);
        await page.evaluate(
          (dir: string, amt: number) => {
            if (dir === "top") window.scrollTo({ top: 0, behavior: "instant" });
            else if (dir === "bottom")
              window.scrollTo({
                top: document.documentElement.scrollHeight,
                behavior: "instant",
              });
            else if (dir === "up")
              window.scrollBy({ top: -amt, behavior: "instant" });
            else window.scrollBy({ top: amt, behavior: "instant" });
          },
          action.direction,
          action.amount ?? 540,
        );
        const afterY = await page.evaluate(() => window.scrollY || 0).catch(() => 0);
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message:
            afterY !== beforeY
              ? `Scrolled ${action.direction} (${Math.round(beforeY)}px → ${Math.round(afterY)}px).`
              : `Already at ${action.direction} scroll boundary.`,
          afterUrl: obs.url,
          stateChanged: afterY !== beforeY,
          observation: obs,
        });
      }

      case "press_key": {
        // Pre-action focused-element check prevents keyboard approval bypass via Enter/Space.
        if (!options.bypassSensitiveGate && (action.key === "Enter" || action.key === "Space")) {
          const activeInfo = await page
            .evaluate(() => {
              const el = document.activeElement;
              if (!el || el === document.body) return null;
              return {
                tag: el.tagName.toLowerCase(),
                text: (
                  (el as HTMLElement).innerText ||
                  el.getAttribute("aria-label") ||
                  (el as HTMLInputElement).value ||
                  ""
                )
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 80),
                href: el instanceof HTMLAnchorElement ? el.href : undefined,
                inSensitiveForm: Boolean(
                  el.closest?.("form")?.querySelector(
                    'input[type="password"], input[autocomplete*="cc-"], input[name*="card" i], input[name*="cvv" i]',
                  ),
                ),
              };
            })
            .catch(() => null);
          if (activeInfo) {
            const check = classifySensitiveAction(
              {
                type: "click",
                text: activeInfo.text,
                selector: activeInfo.href,
              },
              options.lastObservation,
            );
            if (activeInfo.inSensitiveForm || check.sensitive) {
              const reason = activeInfo.inSensitiveForm
                ? `Pressing ${action.key} inside a sensitive password or payment form requires your approval.`
                : check.reason;
              return finish({
                status: "approval_required",
                verified: false,
                strategyUsed: "native",
                message: reason,
                afterUrl: redactSensitiveUrl(beforeUrl),
                stateChanged: false,
                pendingApproval: makePendingApproval(action, reason, beforeUrl),
              });
            }
          }
        }
        await page.keyboard.press(action.key);
        await new Promise((r) => setTimeout(r, 300));
        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "Key action navigated to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          message: intervention ? intervention.message : `Pressed ${action.key}.`,
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
          intervention: intervention ?? undefined,
        });
      }

      case "select_option": {
        const resolved = await resolveElementSelector(page, action);
        if (!resolved.exists) {
          const fresh = await observe(page, session, { signal: options.signal });
          return finish({
            status: "stale_element",
            verified: false,
            message: "Select element not found.",
            afterUrl: fresh.url,
            stateChanged: false,
            observation: fresh,
          });
        }
        const selected = await page.evaluate(
          (sel: string, val?: string, label?: string) => {
            const findDeep = (root: Document | ShadowRoot): Element | null => {
              const direct = root.querySelector(sel);
              if (direct) return direct;
              for (const node of Array.from(root.querySelectorAll("*"))) {
                if (node.shadowRoot) {
                  const hit = findDeep(node.shadowRoot);
                  if (hit) return hit;
                }
              }
              return null;
            };
            let el = findDeep(document);
            if (!el) {
              for (const iframe of Array.from(document.querySelectorAll("iframe")).slice(0, 4)) {
                try {
                  if (iframe.contentDocument) {
                    el = findDeep(iframe.contentDocument);
                    if (el) break;
                  }
                } catch {
                  // Cross-origin iframe
                }
              }
            }
            if (!(el instanceof HTMLSelectElement)) return null;
            const opt = Array.from(el.options).find(
              (o) =>
                (val !== undefined && o.value === val) ||
                (label !== undefined &&
                  o.text.trim().toLowerCase() === label.trim().toLowerCase()),
            );
            if (!opt) return null;
            el.value = opt.value;
            el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            return el.value;
          },
          resolved.selector,
          action.value,
          action.label,
        );
        if (selected === null) {
          const fresh = await observe(page, session, { signal: options.signal });
          return finish({
            status: "stale_element",
            verified: false,
            message: "Requested option was not found in the select element.",
            afterUrl: fresh.url,
            stateChanged: false,
            observation: fresh,
          });
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: `Selected option "${stripPromptNoise(selected, 40)}".`,
          afterUrl: obs.url,
          stateChanged: true,
          observation: obs,
        });
      }

      case "open_tab": {
        const newTab = await openManagedTab(session, action.url);
        page = newTab.page;
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: `Opened tab ${newTab.tabId}${action.url ? ` at ${obs.url}` : ""}.`,
          afterUrl: obs.url,
          stateChanged: true,
          observation: obs,
        });
      }

      case "switch_tab": {
        const target = await switchManagedTab(session, action.tabId);
        page = target.page;
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: `Switched to tab ${target.tabId}.`,
          afterUrl: obs.url,
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
        });
      }

      case "close_tab": {
        const res = await closeManagedTab(session, action.tabId);
        page = getActiveTab(session).page;
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: `Closed tab ${res.closedTabId} (${res.remainingTabs} remaining).`,
          afterUrl: obs.url,
          stateChanged: true,
          observation: obs,
        });
      }

      case "go_back": {
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => null);
        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "History navigation pointed to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: obs.url !== beforeUrl ? `Went back to ${obs.url}.` : "No previous page in history.",
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
        });
      }

      case "go_forward": {
        await page.goForward({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => null);
        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "History navigation pointed to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: obs.url !== beforeUrl ? `Went forward to ${obs.url}.` : "No forward page in history.",
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
        });
      }

      case "reload": {
        const resp = await page.reload({ waitUntil: "domcontentloaded", timeout: 12_000 });
        if (!(await verifyAfterUrlSafe(page))) {
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "Reload redirected to a blocked destination and was reverted.",
            afterUrl: redactSensitiveUrl(safePageUrl(page)),
            stateChanged: false,
          });
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const reloadErr = detectPageError({
          status: resp && typeof resp.status === "function" ? resp.status() : 0,
          title: obs.title,
          text: obs.visibleText,
          url: obs.url,
        });
        return finish({
          status: reloadErr.isError ? "navigation_failed" : "ok",
          verified: !reloadErr.isError,
          message: reloadErr.isError
            ? reloadErr.message ?? "Reload returned an error page."
            : `Reloaded ${obs.title || obs.url}.`,
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: true,
          observation: obs,
        });
      }

      case "wait_for_element": {
        const timeoutMs = action.timeoutMs ?? 5000;
        const deadline = Date.now() + timeoutMs;
        let found = false;
        while (Date.now() < deadline) {
          options.signal.throwIfAborted();
          const res = await resolveElementSelector(page, action);
          if (res.exists) {
            found = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: found ? "ok" : "timeout",
          verified: found,
          message: found ? "Target element appeared." : `Timed out waiting for element after ${timeoutMs}ms.`,
          afterUrl: obs.url,
          stateChanged: false,
          observation: obs,
        });
      }

      case "extract": {
        const maxChars = action.maxChars ?? 3600;
        const obs = await observe(page, session, {
          maxTextChars: maxChars,
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        let extracted = obs.visibleText;
        if (action.scope === "links") {
          extracted = obs.interactiveElements
            .filter((e) => e.tag === "a" && e.href)
            .map((e) => `- ${e.name || e.href}: ${e.href}`)
            .join("\n")
            .slice(0, maxChars);
        } else if (action.scope === "tables") {
          extracted = JSON.stringify(obs.tables ?? []).slice(0, maxChars);
        } else if (action.scope === "pagination") {
          extracted = obs.interactiveElements
            .filter((e) =>
              /\b(?:next|prev|previous|page\s+\d+|older|newer|load\s+more)\b/i.test(
                e.name,
              ),
            )
            .map((e) => `- ${e.ref}: "${e.name}"${e.href ? ` (${e.href})` : ""}`)
            .join("\n")
            .slice(0, maxChars);
        } else if (action.scope === "forms") {
          extracted = JSON.stringify(obs.forms).slice(0, maxChars);
        } else if (action.scope === "page") {
          extracted = await page
            .evaluate(
              (lim: number) =>
                (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, lim),
              maxChars,
            )
            .catch(() => obs.visibleText);
        }
        return finish({
          status: "ok",
          verified: Boolean(extracted),
          message: `Extracted ${extracted.length} characters (${action.scope}).`,
          afterUrl: obs.url,
          stateChanged: false,
          extracted,
          observation: obs,
        });
      }

      case "screenshot": {
        const cap = await captureBoundedScreenshot(page, {
          quality: action.quality,
          fullPage: action.fullPage,
        });
        // Reuse fresh observation on the same URL to avoid redundant DOM extraction.
        const currentSafe = redactSensitiveUrl(safePageUrl(page));
        const canReuseObs =
          options.lastObservation &&
          options.lastObservation.url === currentSafe &&
          Date.now() - options.lastObservation.observedAt < 10_000;
        const obs = canReuseObs
          ? { ...options.lastObservation! }
          : await observe(page, session, {
              includeScreenshot: false,
              includeAccessibility: false,
              signal: options.signal,
            });
        if (cap.base64) {
          obs.screenshotBase64 = cap.base64;
          obs.screenshotBytes = cap.bytes;
        }
        return finish({
          status: cap.base64 ? "ok" : "error",
          verified: Boolean(cap.base64),
          message: cap.base64
            ? `Captured screenshot (${Math.round((cap.bytes ?? 0) / 1024)} KB base64).`
            : "Could not capture screenshot within size limits.",
          afterUrl: redactSensitiveUrl(obs.url),
          stateChanged: false,
          observation: obs,
        });
      }
    }
  } catch (err) {
    if (options.signal.aborted) throw err;
    if (err instanceof Problem && err.code === "ssrf_blocked") {
      return finish({
        status: "blocked_ssrf",
        verified: false,
        message: err.message,
        afterUrl: beforeUrl,
        stateChanged: false,
      });
    }
    const msg = err instanceof Error ? err.message : "Browser action failed.";
    const isTimeout = /timeout|timed out/i.test(msg);
    const consequential = isConsequentialAction(action, options.lastObservation);
    return finish({
      status: isTimeout ? "timeout" : "error",
      verified: false,
      ...(consequential ? { uncertainOutcome: true } : {}),
      message: consequential
        ? `${stripPromptNoise(msg, 120)} (consequential action outcome uncertain — auto-replay blocked)`
        : stripPromptNoise(msg, 180),
      afterUrl: redactSensitiveUrl(safePageUrl(page)),
      stateChanged: false,
    });
  }
}
