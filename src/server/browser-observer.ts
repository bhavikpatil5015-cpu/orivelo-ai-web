/**
 * Orivelo AI — Phase 6.2 Structured & Visual Browser Observation Layer
 *
 * Inspects real Chromium pages using:
 * - DOM inspection + open Shadow DOM + same-origin nested frames
 * - Stable element references (`data-orivelo-ref="e1"`, ...) with visual bounding boxes
 * - Accessibility tree snapshots (with DOM ARIA fallback)
 * - Structured page intelligence (type, language, search, pagination, filters, dialogs, consent, canvas, loading/errors)
 * - Structured tables & ad/chrome-filtered main text extraction
 * - Form & sensitive-field detection (password/OTP/card redacted)
 * - Privacy-safe bounded JPEG screenshots (suppressed automatically on auth/password/payment pages)
 */

import type { Page } from "@cloudflare/puppeteer";
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_MAX_SCREENSHOT_BASE64,
  BROWSER_MAX_VISIBLE_TEXT,
  detectUserIntervention,
  type BrowserElementRect,
  type BrowserElementRef,
  type BrowserFormSummary,
  type BrowserObservation,
  type BrowserPageIntelligence,
  type BrowserPageType,
  type BrowserTableSummary,
} from "../lib/browser.ts";
import {
  fenceBrowserObservation,
  redactFormValue,
  redactSensitiveUrl,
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
  lang: string;
  readyState: string;
  scrollY: number;
  scrollHeight: number;
  viewportWidth: number;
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
    inShadowDom?: boolean;
    rect?: BrowserElementRect;
    options?: Array<{ value: string; label: string }>;
  }>;
  forms: BrowserFormSummary[];
  tables: BrowserTableSummary[];
  pageSignals: {
    hasSearch: boolean;
    hasPagination: boolean;
    hasFilters: boolean;
    hasDialogs: boolean;
    hasConsentBanner: boolean;
    canvasCount: number;
    frameCount: number;
    isLoading: boolean;
    errorBanner?: string;
    landmarks: string[];
  };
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
      (name ||
        [
          "heading",
          "button",
          "link",
          "textbox",
          "combobox",
          "checkbox",
          "main",
          "navigation",
          "form",
          "dialog",
          "table",
        ].includes(role))
    ) {
      const indent = "  ".repeat(Math.min(depth, 3));
      lines.push(
        `${indent}${role}${name ? `: "${name}"` : ""}${n.disabled ? " [disabled]" : ""}`,
      );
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

export function classifyPageIntelligence(
  url: string,
  title: string,
  visibleText: string,
  forms: BrowserFormSummary[],
  signals: RawDomSnapshot["pageSignals"],
  tableCount: number,
  lang: string,
  interventionKind?: string,
): BrowserPageIntelligence {
  let pageType: BrowserPageType = "unknown";
  const lowerSample = `${title}\n${visibleText.slice(0, 600)}`.toLowerCase();
  if (interventionKind === "auth_required" || interventionKind === "mfa_required") {
    pageType = "auth";
  } else if (signals.errorBanner || /\b(?:404|not found|500|server error|page unavailable)\b/i.test(title)) {
    pageType = "error";
  } else if (signals.isLoading && visibleText.length < 180) {
    pageType = "loading";
  } else if (signals.hasConsentBanner && visibleText.length < 600) {
    pageType = "consent";
  } else if (signals.hasSearch && /[?&](?:q|query|search|s)=/i.test(url)) {
    pageType = "search";
  } else if (/\/(?:docs?|documentation|guide|reference|api|wiki)\b/i.test(url)) {
    pageType = "docs";
  } else if (tableCount > 0 || (signals.hasFilters && signals.hasPagination)) {
    pageType = "listing";
  } else if (forms.some((f) => f.fieldRefs.length >= 2)) {
    pageType = "form";
  } else if (/\b(?:dashboard|overview|analytics|settings)\b/i.test(lowerSample)) {
    pageType = "dashboard";
  } else if (visibleText.length >= 400) {
    pageType = "article";
  }

  return {
    pageType,
    language: lang || "unknown",
    hasSearch: signals.hasSearch,
    hasPagination: signals.hasPagination,
    hasFilters: signals.hasFilters,
    hasTables: tableCount > 0,
    hasDialogs: signals.hasDialogs,
    hasConsentBanner: signals.hasConsentBanner,
    hasCanvas: signals.canvasCount > 0,
    isLoading: signals.isLoading,
    errorBanner: signals.errorBanner,
    landmarks: signals.landmarks.slice(0, 8),
    tableCount,
    canvasCount: signals.canvasCount,
    frameCount: signals.frameCount,
  };
}

export async function captureBoundedScreenshot(
  page: Page,
  options: { quality?: number; fullPage?: boolean } = {},
): Promise<{ base64?: string; bytes?: number }> {
  const quality = Math.max(25, Math.min(70, options.quality ?? 40));
  try {
    const image = await page.screenshot({
      type: "jpeg",
      quality,
      fullPage: Boolean(options.fullPage),
      encoding: "base64",
    });
    if (
      typeof image === "string" &&
      image.length > 0 &&
      image.length <= BROWSER_MAX_SCREENSHOT_BASE64
    ) {
      return { base64: image, bytes: image.length };
    }
    if (typeof image === "string" && image.length > BROWSER_MAX_SCREENSHOT_BASE64) {
      const smaller = await page.screenshot({
        type: "jpeg",
        quality: 25,
        fullPage: false,
        encoding: "base64",
      });
      if (
        typeof smaller === "string" &&
        smaller.length <= BROWSER_MAX_SCREENSHOT_BASE64
      ) {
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
  const maxTextChars = Math.min(
    BROWSER_MAX_VISIBLE_TEXT,
    options.maxTextChars ?? BROWSER_MAX_VISIBLE_TEXT,
  );
  const maxElements = Math.min(BROWSER_MAX_ELEMENTS, options.maxElements ?? 38);
  const rawUrl = safePageUrl(page);
  const safeUrl = redactSensitiveUrl(rawUrl);

  const raw = await page.evaluate(
    (textLimit: number, elemLimit: number): RawDomSnapshot => {
      const norm = (s: string | null | undefined, max = 90) =>
        (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

      // Clear prior refs across main document & open shadow roots.
      const clearRefs = (root: Document | ShadowRoot) => {
        root
          .querySelectorAll("[data-orivelo-ref]")
          .forEach((n) => n.removeAttribute("data-orivelo-ref"));
        root.querySelectorAll("*").forEach((el) => {
          if (el.shadowRoot) clearRefs(el.shadowRoot);
        });
      };
      clearRefs(document);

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
        if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement
        ) {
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
        "[role='searchbox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='combobox']",
        "[role='tab']",
        "[role='menuitem']",
        "[role='option']",
        "[contenteditable='true']",
      ].join(",");

      // Collect visible interactive elements across light DOM and open Shadow DOM.
      const collected: Array<{ el: Element; inShadowDom: boolean }> = [];
      const seenEls = new Set<Element>();
      const walkRoot = (root: Document | ShadowRoot, inShadow: boolean, depth: number) => {
        if (depth > 4 || collected.length >= elemLimit * 3) return;
        root.querySelectorAll(selector).forEach((el) => {
          if (!seenEls.has(el) && isVisible(el)) {
            seenEls.add(el);
            collected.push({ el, inShadowDom: inShadow });
          }
        });
        root.querySelectorAll("*").forEach((el) => {
          if (el.shadowRoot) walkRoot(el.shadowRoot, true, depth + 1);
        });
      };
      walkRoot(document, false, 0);

      collected.sort(
        (a, b) => Number(isInViewport(b.el)) - Number(isInViewport(a.el)),
      );

      const elements: RawDomSnapshot["elements"] = [];
      let refIdx = 1;
      for (const { el, inShadowDom } of collected) {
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
        const r = el.getBoundingClientRect();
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
          disabled: Boolean(
            (input as HTMLInputElement | null)?.disabled ||
              el.getAttribute("aria-disabled") === "true",
          ),
          inViewport: isInViewport(el),
          inShadowDom: inShadowDom || undefined,
          rect: {
            x: Math.round(r.x),
            y: Math.round(r.y),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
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

      const tables: BrowserTableSummary[] = Array.from(
        document.querySelectorAll("table"),
      )
        .slice(0, 4)
        .map((tbl) => {
          const headers = Array.from(tbl.querySelectorAll("thead th, tr:first-child th"))
            .slice(0, 8)
            .map((th) => norm(th.textContent, 40))
            .filter(Boolean);
          const bodyRows = Array.from(tbl.querySelectorAll("tbody tr, tr"))
            .filter((tr) => tr.querySelector("td"))
            .slice(0, 5)
            .map((tr) =>
              Array.from(tr.querySelectorAll("td"))
                .slice(0, 8)
                .map((td) => norm(td.textContent, 60)),
            );
          return {
            caption: norm(tbl.querySelector("caption")?.textContent, 60) || undefined,
            headers,
            rows: bodyRows,
            totalRows: tbl.querySelectorAll("tbody tr").length || bodyRows.length,
          };
        })
        .filter((t) => t.headers.length > 0 || t.rows.length > 0);

      // Detect high-level website structure signals.
      const hasSearch = Boolean(
        document.querySelector(
          'input[type="search"], [role="search"], [role="searchbox"], input[name*="search" i], input[placeholder*="search" i]',
        ),
      );
      const hasPagination = Boolean(
        document.querySelector(
          '[aria-label*="pagination" i], nav.pagination, .pagination, a[rel="next"], button[aria-label*="next page" i]',
        ),
      );
      const hasFilters = Boolean(
        document.querySelector(
          '[aria-label*="filter" i], [data-filter], select[name*="sort" i], select[name*="filter" i]',
        ),
      );
      const hasDialogs = Boolean(
        document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]'),
      );
      const dialogText = Array.from(
        document.querySelectorAll('dialog[open], [role="dialog"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]'),
      )
        .slice(0, 3)
        .map((n) => (n.textContent ?? "").slice(0, 300))
        .join(" ");
      const hasConsentBanner =
        /\b(?:accept cookies|cookie preferences|manage cookies|privacy choices|gdpr|consent)\b/i.test(
          dialogText,
        );
      const canvasCount = document.querySelectorAll("canvas").length;
      const frameCount = document.querySelectorAll("iframe").length;
      const isLoading = Boolean(
        document.querySelector('[aria-busy="true"], [role="progressbar"], .loading, .spinner'),
      );
      const errorEl = document.querySelector('[role="alert"], .error-message, .alert-danger');
      const errorBanner = errorEl ? norm(errorEl.textContent, 140) : undefined;
      const landmarks = [
        "main",
        "nav",
        "header",
        "footer",
        "aside",
        "form",
        "dialog",
      ].filter((tag) => Boolean(document.querySelector(tag)));

      // Extract main visible text while stripping scripts, styles, SVGs, and likely ads.
      const root =
        document.querySelector<HTMLElement>("main, article, [role='main']") ??
        document.body;
      const clone = root ? (root.cloneNode(true) as HTMLElement) : null;
      clone
        ?.querySelectorAll(
          'script, style, noscript, svg, template, [aria-label*="advertisement" i], [class*="ad-banner" i], [class*="sponsored" i], [data-ad], ins.adsbygoogle',
        )
        .forEach((n) => n.remove());
      const visibleText = (clone?.innerText ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, textLimit);

      return {
        title: (document.title ?? "").slice(0, 180),
        lang: (document.documentElement.lang ?? "").slice(0, 16),
        readyState: document.readyState,
        scrollY: Math.round(window.scrollY || 0),
        scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
        viewportWidth: Math.round(window.innerWidth || 1024),
        viewportHeight: Math.round(window.innerHeight || 680),
        visibleText,
        elements,
        forms,
        tables,
        pageSignals: {
          hasSearch,
          hasPagination,
          hasFilters,
          hasDialogs,
          hasConsentBanner,
          canvasCount,
          frameCount,
          isLoading,
          errorBanner: errorBanner || undefined,
          landmarks,
        },
      };
    },
    maxTextChars,
    maxElements,
  );

  // Sync tab metadata with redacted URL.
  const activeTab = getActiveTab(session);
  activeTab.url = safeUrl;
  activeTab.title = raw.title;

  const interactiveElements: BrowserElementRef[] = (raw.elements ?? []).map((el) => {
    const redacted = redactFormValue(el.type, `${el.name} ${el.role}`, el.rawValue);
    const safeHref =
      el.href && validateBrowserUrl(el.href).ok
        ? redactSensitiveUrl(el.href)
        : undefined;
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
      inShadowDom: el.inShadowDom,
      rect: el.rect,
      options: el.options,
    };
  });

  // Extract accessibility outline via Puppeteer accessibility API when available.
  let accessibilityOutline: string[] = [];
  if (options.includeAccessibility !== false) {
    try {
      const a11y = (page as unknown as {
        accessibility?: {
          snapshot?: (opts?: {
            interestingOnly?: boolean;
          }) => Promise<AccessibilityNodeLike | null>;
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
        .map(
          (e) =>
            `${e.role}: "${e.name || e.ref}"${e.disabled ? " [disabled]" : ""}`,
        );
    }
  }

  const forms = raw.forms ?? [];
  const tables = raw.tables ?? [];
  const intervention = detectUserIntervention({
    url: safeUrl,
    title: raw.title,
    visibleText: raw.visibleText,
    forms,
  });

  const pageIntel = raw.pageSignals
    ? classifyPageIntelligence(
        safeUrl,
        raw.title,
        raw.visibleText,
        forms,
        raw.pageSignals,
        tables.length,
        raw.lang,
        intervention?.kind,
      )
    : undefined;

  // Privacy guard: NEVER capture screenshots on password, payment, auth, or MFA pages.
  const containsSensitiveInputs =
    forms.some((f) => f.hasPassword || f.hasPaymentField) ||
    intervention?.kind === "auth_required" ||
    intervention?.kind === "mfa_required";

  let screenshotBase64: string | undefined;
  let screenshotBytes: number | undefined;
  let screenshotSuppressedReason: string | undefined;
  if (options.includeScreenshot) {
    if (containsSensitiveInputs) {
      screenshotSuppressedReason =
        "Screenshot withheld on authentication, password, or payment page to protect privacy.";
    } else {
      const cap = await captureBoundedScreenshot(page);
      screenshotBase64 = cap.base64;
      screenshotBytes = cap.bytes;
    }
  }

  return {
    url: safeUrl,
    title: raw.title,
    readyState: raw.readyState,
    activeTabId: session.activeTabId,
    tabs: listSessionTabs(session).map((t) => ({
      ...t,
      url: redactSensitiveUrl(t.url),
    })),
    scrollY: raw.scrollY,
    scrollHeight: raw.scrollHeight,
    viewportWidth: raw.viewportWidth ?? 1024,
    viewportHeight: raw.viewportHeight,
    visibleText: raw.visibleText,
    interactiveElements,
    accessibilityOutline,
    forms,
    tables: tables.length ? tables : undefined,
    pageIntel,
    status: intervention ? intervention.kind : "ready",
    screenshotBase64,
    screenshotBytes,
    screenshotSuppressedReason,
    observedAt: Date.now(),
  };
}

export function formatObservationForQwen(obs: BrowserObservation): string {
  return fenceBrowserObservation(obs);
}
