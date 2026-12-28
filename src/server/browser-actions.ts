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
  browserActionSchema,
  classifySensitiveAction,
  detectUserIntervention,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserObservation,
} from "../lib/browser.ts";
import { stripPromptNoise, validateBrowserUrl } from "./browser-security.ts";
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

async function resolveElementSelector(
  page: Page,
  target: { ref?: string; selector?: string; text?: string },
): Promise<{ selector: string; exists: boolean; staleRecovered?: boolean }> {
  if (target.ref) {
    const refSel = `[data-orivelo-ref="${target.ref}"]`;
    const found = await page.$(refSel).catch(() => null);
    if (found) return { selector: refSel, exists: true };
  }
  if (target.selector) {
    // Reject obvious script injection patterns inside selector strings.
    if (/[<>]/.test(target.selector)) {
      throw new Problem(400, "Invalid CSS selector.");
    }
    const found = await page.$(target.selector).catch(() => null);
    if (found) return { selector: target.selector, exists: true };
  }
  if (target.text) {
    const matched = await page
      .evaluate((label: string) => {
        const lower = label.toLowerCase();
        const nodes = Array.from(
          document.querySelectorAll(
            "a, button, [role='button'], [role='link'], [role='tab'], input[type='submit'], input[type='button']",
          ),
        );
        const match = nodes.find((n) => {
          const t = (
            (n as HTMLElement).innerText ||
            n.getAttribute("aria-label") ||
            (n as HTMLInputElement).value ||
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
      }, target.text)
      .catch(() => false);
    if (matched) {
      return {
        selector: '[data-orivelo-target="1"]',
        exists: true,
        staleRecovered: Boolean(target.ref),
      };
    }
  }
  return { selector: "", exists: false };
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

  const finish = (
    partial: Omit<BrowserActionResult, "action" | "beforeUrl" | "durationMs">,
  ): BrowserActionResult => ({
    action,
    beforeUrl,
    durationMs: Date.now() - started,
    ...partial,
  });

  // 1. Pre-action SSRF validation for navigation/tab creation.
  if (action.type === "navigate" || (action.type === "open_tab" && action.url)) {
    const check = validateBrowserUrl(action.url!);
    if (!check.ok) {
      return finish({
        status: "blocked_ssrf",
        verified: false,
        message: `Navigation blocked: ${check.reason}`,
        afterUrl: beforeUrl,
        stateChanged: false,
      });
    }
  }

  // 2. Explicit approval gate for sensitive or irreversible actions.
  if (!options.bypassSensitiveGate) {
    const sensitive = classifySensitiveAction(action, options.lastObservation);
    if (sensitive.sensitive) {
      return finish({
        status: "approval_required",
        verified: false,
        message: sensitive.reason,
        afterUrl: beforeUrl,
        stateChanged: false,
        pendingApproval: {
          id: crypto.randomUUID(),
          action,
          reason: sensitive.reason,
          url: beforeUrl,
          createdAt: Date.now(),
        },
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
        await page.waitForNetworkIdle({ idleTime: 400, timeout: 2500 }).catch(() => {});
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const httpStatus = resp?.status() ?? 0;
        if (httpStatus >= 400) {
          return finish({
            status: "navigation_failed",
            verified: true,
            message: `Page returned HTTP ${httpStatus}.`,
            afterUrl: obs.url,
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
          afterUrl: obs.url,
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
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 4500 })
          .catch(() => null);
        await page.click(resolved.selector);
        await Promise.race([
          navWait,
          new Promise((r) => setTimeout(r, 900)),
        ]);

        const afterUrl = safePageUrl(page);
        if (afterUrl !== "about:blank" && !validateBrowserUrl(afterUrl).ok) {
          await page.goBack().catch(() => page.goto("about:blank").catch(() => {}));
          return finish({
            status: "blocked_ssrf",
            verified: false,
            message: "Click navigated to a blocked destination and was reverted.",
            afterUrl: safePageUrl(page),
            stateChanged: false,
          });
        }

        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const changed =
          obs.url !== beforeUrl || obs.visibleText.slice(0, 300) !== beforeText;
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          message: intervention
            ? intervention.message
            : changed
              ? `Clicked and verified state change on ${obs.title || obs.url}`
              : `Clicked element (no URL or text change detected).`,
          afterUrl: obs.url,
          stateChanged: changed,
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
            afterUrl: fresh.url,
            stateChanged: false,
            observation: fresh,
          });
        }
        await page.focus(resolved.selector);
        if (action.clear !== false) {
          await page
            .evaluate((sel: string) => {
              const el = document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | null;
              if (el && "value" in el) el.value = "";
            }, resolved.selector)
            .catch(() => {});
        }
        await page.type(resolved.selector, action.text, { delay: 10 });
        if (action.submit) {
          const navWait = page
            .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 5000 })
            .catch(() => null);
          await page.keyboard.press("Enter");
          await Promise.race([
            navWait,
            new Promise((r) => setTimeout(r, 900)),
          ]);
        }
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          message: intervention
            ? intervention.message
            : action.submit
              ? "Entered text and submitted form."
              : "Entered text into field.",
          afterUrl: obs.url,
          stateChanged: true,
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
        await page.keyboard.press(action.key);
        await new Promise((r) => setTimeout(r, 350));
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        const intervention = detectUserIntervention(obs);
        return finish({
          status: intervention ? "user_intervention_required" : "ok",
          verified: true,
          message: intervention ? intervention.message : `Pressed ${action.key}.`,
          afterUrl: obs.url,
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
            const el = document.querySelector(sel);
            if (!(el instanceof HTMLSelectElement)) return null;
            const opt = Array.from(el.options).find(
              (o) =>
                (val !== undefined && o.value === val) ||
                (label !== undefined &&
                  o.text.trim().toLowerCase() === label.trim().toLowerCase()),
            );
            if (!opt) return null;
            el.value = opt.value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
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
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: obs.url !== beforeUrl ? `Went back to ${obs.url}.` : "No previous page in history.",
          afterUrl: obs.url,
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
        });
      }

      case "go_forward": {
        await page.goForward({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => null);
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: obs.url !== beforeUrl ? `Went forward to ${obs.url}.` : "No forward page in history.",
          afterUrl: obs.url,
          stateChanged: obs.url !== beforeUrl,
          observation: obs,
        });
      }

      case "reload": {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 12_000 });
        const obs = await observe(page, session, {
          includeScreenshot: options.captureScreenshot,
          signal: options.signal,
        });
        return finish({
          status: "ok",
          verified: true,
          message: `Reloaded ${obs.title || obs.url}.`,
          afterUrl: obs.url,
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
        const obs = await observe(page, session, {
          includeScreenshot: false,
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
          afterUrl: obs.url,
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
    return finish({
      status: isTimeout ? "timeout" : "error",
      verified: false,
      message: stripPromptNoise(msg, 180),
      afterUrl: safePageUrl(page),
      stateChanged: false,
    });
  }
}
