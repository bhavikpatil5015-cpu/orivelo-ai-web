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
  detectPageError,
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
  stripPromptNoise,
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
    frameIndex?: number;
    rect?: BrowserElementRect;
    options?: Array<{ value: string; label: string }>;
  }>;
  forms: BrowserFormSummary[];
  tables: BrowserTableSummary[];
  hasStandaloneSensitiveInput?: boolean;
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
  const quality = Math.max(25, Math.min(70, options.quality ?? 36));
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

      // Clear prior refs across main document, open shadow roots, and same-origin iframes.
      const clearRefs = (root: Document | ShadowRoot) => {
        root
          .querySelectorAll("[data-orivelo-ref]")
          .forEach((n) => n.removeAttribute("data-orivelo-ref"));
        root.querySelectorAll("*").forEach((el) => {
          if (el.shadowRoot) clearRefs(el.shadowRoot);
        });
      };
      clearRefs(document);
      const sameOriginIframes: Array<{ doc: Document; index: number; rect: DOMRect }> = [];
      Array.from(document.querySelectorAll("iframe")).slice(0, 4).forEach((iframe, idx) => {
        try {
          const iDoc = iframe.contentDocument;
          if (iDoc) {
            clearRefs(iDoc);
            sameOriginIframes.push({
              doc: iDoc,
              index: idx,
              rect: iframe.getBoundingClientRect(),
            });
          }
        } catch {
          // Cross-origin iframe; safely skipped.
        }
      });

      const isVisible = (el: Element, win: Window = window): boolean => {
        const html = el as HTMLElement;
        if (html.closest?.('[aria-hidden="true"]')) return false;
        const style = win.getComputedStyle(html);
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

      const isInViewport = (el: Element, offsetX = 0, offsetY = 0): boolean => {
        const rect = el.getBoundingClientRect();
        const top = rect.top + offsetY;
        const bottom = rect.bottom + offsetY;
        const left = rect.left + offsetX;
        const right = rect.right + offsetX;
        return (
          bottom >= 0 &&
          right >= 0 &&
          top <= window.innerHeight &&
          left <= window.innerWidth
        );
      };

      const getLabel = (el: Element): string => {
        const ownerRoot =
          typeof el.getRootNode === "function"
            ? (el.getRootNode() as Document | ShadowRoot)
            : document;
        const findById = (id: string) => {
          if (ownerRoot && "getElementById" in ownerRoot && typeof ownerRoot.getElementById === "function") {
            return ownerRoot.getElementById(id) ?? document.getElementById(id);
          }
          const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id;
          return ownerRoot?.querySelector?.(`#${esc}`) ?? document.getElementById(id);
        };
        const aria = el.getAttribute("aria-label");
        if (aria) return norm(aria);
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => findById(id)?.textContent ?? "")
            .join(" ");
          if (text.trim()) return norm(text);
        }
        if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement
        ) {
          if (el.id) {
            const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(el.id) : el.id;
            const lbl =
              ownerRoot?.querySelector?.(`label[for="${esc}"]`) ??
              document.querySelector(`label[for="${esc}"]`);
            if (lbl?.textContent) return norm(lbl.textContent);
          }
          const parentLbl = el.closest("label");
          if (parentLbl?.textContent) return norm(parentLbl.textContent);
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (el.placeholder) return norm(el.placeholder);
          }
          if (el.name) return norm(el.name);
        }
        const placeholder =
          el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder");
        if (placeholder) return norm(placeholder);
        const title = el.getAttribute("title");
        if (title) return norm(title);
        const text = norm((el as HTMLElement).innerText || el.textContent || "");
        if (text) return text;
        const testId = el.getAttribute("data-testid");
        return testId ? norm(testId.replace(/[-_]+/g, " ")) : "";
      };

      const selector = [
        "a[href]",
        "button",
        "summary",
        "input:not([type='hidden'])",
        "select",
        "textarea",
        "[role='button']",
        "[role='link']",
        "[role='textbox']",
        "[role='searchbox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='switch']",
        "[role='slider']",
        "[role='combobox']",
        "[role='listbox']",
        "[role='tab']",
        "[role='menuitem']",
        "[role='option']",
        "[contenteditable='true']",
      ].join(",");

      // Collect visible interactive elements across light DOM, open Shadow DOM, and same-origin iframes.
      const collected: Array<{
        el: Element;
        inShadowDom: boolean;
        frameIndex?: number;
        offsetX: number;
        offsetY: number;
        win: Window;
      }> = [];
      const seenEls = new Set<Element>();
      const walkRoot = (
        root: Document | ShadowRoot,
        inShadow: boolean,
        depth: number,
        frameIndex?: number,
        offsetX = 0,
        offsetY = 0,
        win: Window = window,
      ) => {
        if (depth > 4 || collected.length >= elemLimit * 3) return;
        root.querySelectorAll(selector).forEach((el) => {
          if (!seenEls.has(el) && isVisible(el, win)) {
            seenEls.add(el);
            collected.push({ el, inShadowDom: inShadow, frameIndex, offsetX, offsetY, win });
          }
        });
        root.querySelectorAll("*").forEach((el) => {
          if (el.shadowRoot) {
            walkRoot(el.shadowRoot, true, depth + 1, frameIndex, offsetX, offsetY, win);
          }
        });
      };
      walkRoot(document, false, 0);
      for (const iframeInfo of sameOriginIframes) {
        walkRoot(
          iframeInfo.doc,
          false,
          0,
          iframeInfo.index,
          iframeInfo.rect.x,
          iframeInfo.rect.y,
          iframeInfo.doc.defaultView ?? window,
        );
      }

      collected.sort(
        (a, b) =>
          Number(isInViewport(b.el, b.offsetX, b.offsetY)) -
          Number(isInViewport(a.el, a.offsetX, a.offsetY)),
      );

      const elements: RawDomSnapshot["elements"] = [];
      let refIdx = 1;
      for (const { el, inShadowDom, frameIndex, offsetX, offsetY } of collected) {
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
          inViewport: isInViewport(el, offsetX, offsetY),
          inShadowDom: inShadowDom || undefined,
          frameIndex,
          rect: {
            x: Math.round(r.x + offsetX),
            y: Math.round(r.y + offsetY),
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

      // Detect standalone sensitive fields (password/OTP/card/CVV) even outside <form>,
      // inside open Shadow DOM, or inside same-origin iframes so screenshots are withheld.
      const sensitiveFieldSelector =
        'input[type="password"], input[autocomplete*="cc-"], input[autocomplete="one-time-code"], input[name*="password" i], input[name*="passwd" i], input[name*="otp" i], input[name*="cvv" i], input[name*="cvc" i], input[name*="card" i], input[name*="iban" i], input[name*="ssn" i]';
      const hasSensitiveInRoot = (root: Document | ShadowRoot): boolean => {
        if (root.querySelector(sensitiveFieldSelector)) return true;
        for (const el of Array.from(root.querySelectorAll("*"))) {
          if (el.shadowRoot && hasSensitiveInRoot(el.shadowRoot)) return true;
        }
        return false;
      };
      const hasStandaloneSensitiveInput =
        hasSensitiveInRoot(document) ||
        sameOriginIframes.some((info) => hasSensitiveInRoot(info.doc));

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
        hasStandaloneSensitiveInput,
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
      frameIndex: el.frameIndex,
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
  const safeTitle = stripPromptNoise(raw.title ?? "", 180);
  const safeVisibleText = stripPromptNoise(raw.visibleText ?? "", maxTextChars);
  const intervention = detectUserIntervention({
    url: safeUrl,
    title: safeTitle,
    visibleText: safeVisibleText,
    forms,
  });

  const pageError = detectPageError({
    url: safeUrl,
    title: safeTitle,
    text: safeVisibleText,
  });

  const pageIntel = raw.pageSignals
    ? classifyPageIntelligence(
        safeUrl,
        safeTitle,
        safeVisibleText,
        forms,
        pageError.isError && !raw.pageSignals.errorBanner
          ? { ...raw.pageSignals, errorBanner: pageError.message }
          : raw.pageSignals,
        tables.length,
        raw.lang,
        intervention?.kind,
      )
    : undefined;

  // Privacy guard: NEVER capture screenshots on password, payment, OTP, auth, or MFA pages,
  // including standalone inputs outside <form>, Shadow DOM, or same-origin iframes.
  const containsSensitiveInputs =
    Boolean(raw.hasStandaloneSensitiveInput) ||
    forms.some((f) => f.hasPassword || f.hasPaymentField) ||
    interactiveElements.some((e) => e.sensitive || e.type === "password") ||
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
    title: safeTitle,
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
    visibleText: safeVisibleText,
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

export function formatObservationForQwen(
  obs: BrowserObservation,
  options?: { compact?: boolean },
): string {
  return fenceBrowserObservation(obs, options);
}
