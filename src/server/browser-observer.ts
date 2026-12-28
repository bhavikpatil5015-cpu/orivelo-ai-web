/**
 * Orivelo AI — Structured Browser Observation Layer
 *
 * Inspects real Chromium pages using:
 * - DOM inspection + semantic element identification
 * - Stable element references (`data-orivelo-ref="e1"`, `e2`, ...)
 * - Accessibility tree snapshots (with DOM ARIA fallback)
 * - Compact visible text extraction
 * - Form & sensitive-field detection (password/OTP/card redacted)
 * - Bounded JPEG screenshots (for UI preview; model reasoning stays
 *   DOM+accessibility until multimodal Workers AI payloads are verified)
 */

import type { Page } from "@cloudflare/puppeteer";
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_MAX_SCREENSHOT_BASE64,
  BROWSER_MAX_VISIBLE_TEXT,
  detectUserIntervention,
  type BrowserElementRef,
  type BrowserFormSummary,
  type BrowserObservation,
} from "../lib/browser.ts";
import {
  fenceBrowserObservation,
  redactFormValue,
  validateBrowserUrl,
} from "./browser-security.ts";
import {
  getActiveTab,
  listSessionTabs,
  safePageUrl,
  type ManagedBrowserSession,
} from "./browser-session.ts";

interface RawDomSnapshot {
  title: string;
  readyState: string;
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  visibleText: string;
  elements: Array<{
    ref: string;
    tag: string;
    role: string;
    name: string;
    type?: string;
    href?: string;
    rawValue?: string;
    disabled?: boolean;
    inViewport: boolean;
    options?: Array<{ value: string; label: string }>;
  }>;
  forms: BrowserFormSummary[];
}

interface AccessibilityNodeLike {
  role?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  children?: AccessibilityNodeLike[];
}

function flattenAccessibilityTree(
  node: AccessibilityNodeLike | null | undefined,
  maxLines = 28,
): string[] {
  const lines: string[] = [];
  const walk = (n: AccessibilityNodeLike, depth: number) => {
    if (!n || lines.length >= maxLines || depth > 5) return;
    const role = (n.role ?? "").trim();
    const name = (n.name ?? "").replace(/\s+/g, " ").trim().slice(0, 72);
    if (
      role &&
      role !== "none" &&
      role !== "generic" &&
      role !== "StaticText" &&
      (name || ["heading", "button", "link", "textbox", "combobox", "checkbox", "main", "navigation", "form"].includes(role))
    ) {
      const indent = "  ".repeat(Math.min(depth, 3));
      lines.push(`${indent}${role}${name ? `: "${name}"` : ""}${n.disabled ? " [disabled]" : ""}`);
    }
    if (Array.isArray(n.children)) {
      for (const child of n.children) {
        if (lines.length >= maxLines) break;
        walk(child, depth + 1);
      }
    }
  };
  if (node) walk(node, 0);
  return lines;
}

export async function captureBoundedScreenshot(
  page: Page,
  options: { quality?: number; fullPage?: boolean } = {},
): Promise<{ base64?: string; bytes?: number }> {
  const quality = Math.max(25, Math.min(70, options.quality ?? 42));
  try {
    const image = await page.screenshot({
      type: "jpeg",
      quality,
      fullPage: Boolean(options.fullPage),
      encoding: "base64",
    });
    if (typeof image === "string" && image.length > 0 && image.length <= BROWSER_MAX_SCREENSHOT_BASE64) {
      return { base64: image, bytes: image.length };
    }
    // Retry once at lower quality if capture exceeded payload budget.
    if (typeof image === "string" && image.length > BROWSER_MAX_SCREENSHOT_BASE64) {
      const smaller = await page.screenshot({
        type: "jpeg",
        quality: 26,
        fullPage: false,
        encoding: "base64",
      });
      if (typeof smaller === "string" && smaller.length <= BROWSER_MAX_SCREENSHOT_BASE64) {
        return { base64: smaller, bytes: smaller.length };
      }
    }
  } catch {
    // Screenshot failure should not abort textual observation.
  }
  return {};
}

export async function observePage(
  page: Page,
  session: ManagedBrowserSession,
  options: {
    includeScreenshot?: boolean;
    includeAccessibility?: boolean;
    maxTextChars?: number;
    maxElements?: number;
    signal?: AbortSignal;
  } = {},
): Promise<BrowserObservation> {
  options.signal?.throwIfAborted();
  const maxTextChars = Math.min(BROWSER_MAX_VISIBLE_TEXT, options.maxTextChars ?? BROWSER_MAX_VISIBLE_TEXT);
  const maxElements = Math.min(BROWSER_MAX_ELEMENTS, options.maxElements ?? 35);
  const url = safePageUrl(page);

  const raw = await page.evaluate(
    (textLimit: number, elemLimit: number): RawDomSnapshot => {
      const norm = (s: string | null | undefined, max = 90) =>
        (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

      // Clear prior refs so references match the latest DOM snapshot accurately.
      document
        .querySelectorAll("[data-orivelo-ref]")
        .forEach((n) => n.removeAttribute("data-orivelo-ref"));

      const isVisible = (el: Element): boolean => {
        const html = el as HTMLElement;
        const style = window.getComputedStyle(html);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") === 0
        ) {
          return false;
        }
        const rect = html.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
      };

      const isInViewport = (el: Element): boolean => {
        const rect = el.getBoundingClientRect();
        return (
          rect.bottom >= 0 &&
          rect.right >= 0 &&
          rect.top <= window.innerHeight &&
          rect.left <= window.innerWidth
        );
      };

      const getLabel = (el: Element): string => {
        const aria = el.getAttribute("aria-label");
        if (aria) return norm(aria);
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ");
          if (text.trim()) return norm(text);
        }
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          if (el.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (lbl?.textContent) return norm(lbl.textContent);
          }
          const parentLbl = el.closest("label");
          if (parentLbl?.textContent) return norm(parentLbl.textContent);
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (el.placeholder) return norm(el.placeholder);
          }
          if (el.name) return norm(el.name);
        }
        const title = el.getAttribute("title");
        if (title) return norm(title);
        return norm((el as HTMLElement).innerText || el.textContent || "");
      };

      const selector = [
        "a[href]",
        "button",
        "input:not([type='hidden'])",
        "select",
        "textarea",
        "[role='button']",
        "[role='link']",
        "[role='textbox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='combobox']",
        "[role='tab']",
        "[role='menuitem']",
        "[contenteditable='true']",
      ].join(",");

      const candidates = Array.from(document.querySelectorAll(selector))
        .filter(isVisible)
        .sort((a, b) => Number(isInViewport(b)) - Number(isInViewport(a)));

      const elements: RawDomSnapshot["elements"] = [];
      let refIdx = 1;
      for (const el of candidates) {
        if (elements.length >= elemLimit) break;
        const ref = `e${refIdx++}`;
        el.setAttribute("data-orivelo-ref", ref);
        const tag = el.tagName.toLowerCase();
        const role =
          el.getAttribute("role") ||
          (tag === "a"
            ? "link"
            : tag === "button"
              ? "button"
              : tag === "select"
                ? "combobox"
                : tag === "textarea"
                  ? "textbox"
                  : tag === "input"
                    ? (el as HTMLInputElement).type || "textbox"
                    : tag);
        const input =
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement
            ? el
            : null;
        const entry: RawDomSnapshot["elements"][number] = {
          ref,
          tag,
          role,
          name: getLabel(el),
          type: el instanceof HTMLInputElement ? el.type : undefined,
          href: el instanceof HTMLAnchorElement ? el.href : undefined,
          rawValue:
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value
              : el instanceof HTMLSelectElement
                ? el.value
                : undefined,
          disabled: Boolean((input as HTMLInputElement | null)?.disabled || el.getAttribute("aria-disabled") === "true"),
          inViewport: isInViewport(el),
        };
        if (el instanceof HTMLSelectElement) {
          entry.options = Array.from(el.options)
            .slice(0, 8)
            .map((o) => ({ value: norm(o.value, 60), label: norm(o.text, 60) }));
        }
        elements.push(entry);
      }

      const forms: BrowserFormSummary[] = Array.from(document.querySelectorAll("form"))
        .slice(0, 8)
        .map((form) => {
          const hasPassword = Boolean(form.querySelector('input[type="password"]'));
          const hasPaymentField = Boolean(
            form.querySelector(
              'input[autocomplete*="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i], input[name*="iban" i]',
            ),
          );
          const fieldRefs = Array.from(form.querySelectorAll("[data-orivelo-ref]"))
            .slice(0, 12)
            .map((n) => n.getAttribute("data-orivelo-ref") || "")
            .filter(Boolean);
          return {
            id: form.id || undefined,
            action: form.getAttribute("action") || undefined,
            method: (form.getAttribute("method") || "get").toLowerCase(),
            hasPassword,
            hasPaymentField,
            fieldRefs,
          };
        });

      const root =
        document.querySelector<HTMLElement>("main, article, [role='main']") ??
        document.body;
      const clone = root ? (root.cloneNode(true) as HTMLElement) : null;
      clone
        ?.querySelectorAll("script, style, noscript, svg, template")
        .forEach((n) => n.remove());
      const visibleText = (clone?.innerText ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, textLimit);

      return {
        title: (document.title ?? "").slice(0, 180),
        readyState: document.readyState,
        scrollY: Math.round(window.scrollY || 0),
        scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
        viewportHeight: Math.round(window.innerHeight || 0),
        visibleText,
        elements,
        forms,
      };
    },
    maxTextChars,
    maxElements,
  );

  // Sync tab metadata.
  const activeTab = getActiveTab(session);
  activeTab.url = url;
  activeTab.title = raw.title;

  const interactiveElements: BrowserElementRef[] = raw.elements.map((el) => {
    const redacted = redactFormValue(el.type, `${el.name} ${el.role}`, el.rawValue);
    const safeHref = el.href && validateBrowserUrl(el.href).ok ? el.href : undefined;
    return {
      ref: el.ref,
      tag: el.tag,
      role: el.role,
      name: el.name,
      type: el.type,
      href: safeHref,
      valuePreview: redacted.valuePreview,
      disabled: el.disabled,
      sensitive: redacted.sensitive,
      inViewport: el.inViewport,
      options: el.options,
    };
  });

  // Extract accessibility outline via Puppeteer accessibility API when available.
  let accessibilityOutline: string[] = [];
  if (options.includeAccessibility !== false) {
    try {
      const a11y = (page as unknown as {
        accessibility?: {
          snapshot?: (opts?: { interestingOnly?: boolean }) => Promise<AccessibilityNodeLike | null>;
        };
      }).accessibility;
      if (a11y?.snapshot) {
        const snap = await a11y.snapshot({ interestingOnly: true });
        accessibilityOutline = flattenAccessibilityTree(snap, 24);
      }
    } catch {
      accessibilityOutline = [];
    }
    if (!accessibilityOutline.length) {
      accessibilityOutline = interactiveElements
        .slice(0, 18)
        .map((e) => `${e.role}: "${e.name || e.ref}"${e.disabled ? " [disabled]" : ""}`);
    }
  }

  let screenshotBase64: string | undefined;
  let screenshotBytes: number | undefined;
  if (options.includeScreenshot) {
    const cap = await captureBoundedScreenshot(page);
    screenshotBase64 = cap.base64;
    screenshotBytes = cap.bytes;
  }

  const intervention = detectUserIntervention({
    url,
    title: raw.title,
    visibleText: raw.visibleText,
    forms: raw.forms,
  });

  return {
    url,
    title: raw.title,
    readyState: raw.readyState,
    activeTabId: session.activeTabId,
    tabs: listSessionTabs(session),
    scrollY: raw.scrollY,
    scrollHeight: raw.scrollHeight,
    viewportHeight: raw.viewportHeight,
    visibleText: raw.visibleText,
    interactiveElements,
    accessibilityOutline,
    forms: raw.forms,
    status: intervention ? intervention.kind : "ready",
    screenshotBase64,
    screenshotBytes,
    observedAt: Date.now(),
  };
}

export function formatObservationForQwen(obs: BrowserObservation): string {
  return fenceBrowserObservation(obs);
}
