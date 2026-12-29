/**
 * Orivelo AI — Phase 6.1 Autonomous Browser Shared Contracts
 *
 * Zero-dependency browser-safe schemas, action types, 4-tier routing helpers,
 * sensitive-action approval classifiers, and user-intervention detectors.
 */

import { z } from "zod";
import { WORKERS_AI_MODELS } from "./models.ts";
import { researchIntent } from "./router.ts";

export const BROWSER_MAX_STEPS = 8;
export const BROWSER_DEFAULT_MAX_STEPS = 6;
export const BROWSER_MAX_TABS = 4;
export const BROWSER_MAX_SCREENSHOT_BASE64 = 180_000;
export const BROWSER_MAX_SCREENSHOT_DATA_URL = 190_000;
export const BROWSER_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const BROWSER_MAX_ELEMENTS = 45;
export const BROWSER_MAX_VISIBLE_TEXT = 3_600;
export const BROWSER_FREE_DAILY_MS = 10 * 60 * 1000; // Cloudflare Workers Free: 10 min/day
export const BROWSER_FREE_MAX_CONCURRENT = 3; // Cloudflare Workers Free: 3 concurrent browsers
export const BROWSER_KEEP_ALIVE_DEFAULT_MS = 120_000;
export const BROWSER_IDLE_CLOSE_MS = 90_000;

export type BrowserRoutingMode = "normal" | "search" | "extract" | "browser";

export interface BrowserRouteDecision {
  mode: BrowserRoutingMode;
  urls: string[];
  reason: string;
  needsScreenshot: boolean;
  needsInteraction: boolean;
}

export const BROWSER_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Space",
  "PageDown",
  "PageUp",
  "Home",
  "End",
] as const;

export const browserActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("navigate"),
    url: z.string().trim().min(1).max(500),
  }),
  z.object({
    type: z.literal("observe"),
    includeScreenshot: z.boolean().optional(),
    includeAccessibility: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("click"),
    ref: z.string().trim().regex(/^e\d{1,3}$/).optional(),
    selector: z.string().trim().min(1).max(200).optional(),
    text: z.string().trim().min(1).max(120).optional(),
    role: z.string().trim().min(1).max(40).optional(),
    expectedOutcome: z.string().trim().max(160).optional(),
  }),
  z.object({
    type: z.literal("click_at"),
    x: z.number().finite().min(0).max(4096),
    y: z.number().finite().min(0).max(4096),
    normalized: z.boolean().optional(),
    description: z.string().trim().max(120).optional(),
    expectedOutcome: z.string().trim().max(160).optional(),
  }),
  z.object({
    type: z.literal("type"),
    ref: z.string().trim().regex(/^e\d{1,3}$/).optional(),
    selector: z.string().trim().min(1).max(200).optional(),
    text: z.string().max(500),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    expectedOutcome: z.string().trim().max(160).optional(),
  }),
  z.object({
    type: z.literal("scroll"),
    direction: z.enum(["up", "down", "top", "bottom"]).default("down"),
    amount: z.number().int().min(100).max(2400).optional(),
  }),
  z.object({
    type: z.literal("press_key"),
    key: z.enum(BROWSER_KEYS),
  }),
  z.object({
    type: z.literal("select_option"),
    ref: z.string().trim().regex(/^e\d{1,3}$/).optional(),
    selector: z.string().trim().min(1).max(200).optional(),
    value: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
  }),
  z.object({
    type: z.literal("open_tab"),
    url: z.string().trim().min(1).max(500).optional(),
  }),
  z.object({
    type: z.literal("switch_tab"),
    tabId: z.string().trim().regex(/^t\d{1,2}$/),
  }),
  z.object({
    type: z.literal("close_tab"),
    tabId: z.string().trim().regex(/^t\d{1,2}$/).optional(),
  }),
  z.object({
    type: z.literal("go_back"),
  }),
  z.object({
    type: z.literal("go_forward"),
  }),
  z.object({
    type: z.literal("reload"),
  }),
  z.object({
    type: z.literal("wait_for_element"),
    ref: z.string().trim().regex(/^e\d{1,3}$/).optional(),
    selector: z.string().trim().min(1).max(200).optional(),
    text: z.string().trim().min(1).max(120).optional(),
    timeoutMs: z.number().int().min(500).max(10_000).optional(),
  }),
  z.object({
    type: z.literal("extract"),
    scope: z.enum(["main", "page", "links", "forms", "tables", "pagination"]).default("main"),
    maxChars: z.number().int().min(200).max(8_000).optional(),
  }),
  z.object({
    type: z.literal("screenshot"),
    quality: z.number().int().min(25).max(70).optional(),
    fullPage: z.boolean().optional(),
  }),
]);

export type BrowserAction = z.infer<typeof browserActionSchema>;

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserElementRef {
  ref: string;
  tag: string;
  role: string;
  name: string;
  type?: string;
  href?: string;
  valuePreview?: string;
  disabled?: boolean;
  sensitive?: boolean;
  inViewport: boolean;
  inShadowDom?: boolean;
  frameIndex?: number;
  rect?: BrowserElementRect;
  options?: Array<{ value: string; label: string }>;
}

export interface BrowserTableSummary {
  caption?: string;
  headers: string[];
  rows: string[][];
  totalRows: number;
}

export type BrowserPageType =
  | "search"
  | "article"
  | "docs"
  | "listing"
  | "form"
  | "dashboard"
  | "auth"
  | "consent"
  | "error"
  | "loading"
  | "unknown";

export interface BrowserPageIntelligence {
  pageType: BrowserPageType;
  language: string;
  hasSearch: boolean;
  hasPagination: boolean;
  hasFilters: boolean;
  hasTables: boolean;
  hasDialogs: boolean;
  hasConsentBanner: boolean;
  hasCanvas: boolean;
  isLoading: boolean;
  errorBanner?: string;
  landmarks: string[];
  tableCount: number;
  canvasCount: number;
  frameCount: number;
}

export interface BrowserFormSummary {
  id?: string;
  action?: string;
  method?: string;
  hasPassword: boolean;
  hasPaymentField: boolean;
  fieldRefs: string[];
}

export type BrowserInterventionKind = "auth_required" | "captcha_detected" | "mfa_required";

export interface BrowserIntervention {
  kind: BrowserInterventionKind;
  message: string;
  url: string;
}

export interface BrowserPendingApproval {
  id: string;
  action: BrowserAction;
  reason: string;
  url: string;
  createdAt: number;
  expiresAt?: number;
}

export interface BrowserObservation {
  url: string;
  title: string;
  readyState: string;
  activeTabId: string;
  tabs: BrowserTabInfo[];
  scrollY: number;
  scrollHeight: number;
  viewportWidth?: number;
  viewportHeight: number;
  visibleText: string;
  interactiveElements: BrowserElementRef[];
  accessibilityOutline: string[];
  forms: BrowserFormSummary[];
  tables?: BrowserTableSummary[];
  pageIntel?: BrowserPageIntelligence;
  status: "ready" | "auth_required" | "captcha_detected" | "mfa_required" | "error";
  screenshotBase64?: string;
  screenshotBytes?: number;
  screenshotSuppressedReason?: string;
  observedAt: number;
}

export type BrowserActionStrategy = "ref" | "selector" | "semantic" | "coords" | "native";

export interface BrowserStateDiff {
  urlChanged: boolean;
  titleChanged: boolean;
  scrollChanged: boolean;
  textDeltaChars: number;
  elementCountDelta: number;
  becameLoading: boolean;
  dialogChanged?: boolean;
  focusChanged?: boolean;
  controlStateChanged?: boolean;
  summary: string;
}

export interface BrowserActionEvidence {
  step: number;
  type: BrowserAction["type"];
  url: string;
  verified: boolean;
  stateChanged: boolean;
  detail: string;
  strategyUsed?: BrowserActionStrategy;
  bytes?: number;
  timestamp: number;
}

export type BrowserOutcomeKind =
  | "completed"
  | "partially_completed"
  | "blocked"
  | "paused"
  | "cancelled"
  | "failed"
  | "awaiting_approval"
  | "awaiting_user";

export const BROWSER_PLAN_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "skipped",
] as const;

export const browserPlanStepSchema = z.object({
  id: z.string().trim().min(1).max(24),
  title: z.string().trim().min(1).max(120),
  status: z.enum(BROWSER_PLAN_STATUSES).default("pending"),
  dependsOn: z.array(z.string().trim().min(1).max(24)).max(4).optional(),
  targetUrl: z.string().trim().max(300).optional(),
  tabId: z.string().trim().regex(/^t\d{1,2}$/).optional(),
  note: z.string().trim().max(160).optional(),
});

export type BrowserPlanStep = z.infer<typeof browserPlanStepSchema>;

export const browserSuccessCriterionSchema = z.object({
  id: z.string().trim().min(1).max(24),
  description: z.string().trim().min(1).max(180),
  met: z.boolean().default(false),
  evidenceUrl: z.string().trim().max(300).optional(),
  evidenceNote: z.string().trim().max(180).optional(),
});

export type BrowserSuccessCriterion = z.infer<typeof browserSuccessCriterionSchema>;

export const browserClarificationSchema = z.object({
  question: z.string().trim().min(1).max(240),
  options: z.array(z.string().trim().min(1).max(80)).max(4).optional(),
  reason: z.string().trim().min(1).max(180),
});

export type BrowserClarification = z.infer<typeof browserClarificationSchema>;

export const BROWSER_RECOVERY_KINDS = [
  "navigation_failure",
  "stale_element",
  "unexpected_dialog",
  "loading_error",
  "expired_session",
  "duplicate_action",
  "no_progress",
  "unreliable_source",
  "transient_error",
] as const;

export type BrowserRecoveryKind = (typeof BROWSER_RECOVERY_KINDS)[number];

export interface BrowserRecoveryEvent {
  step: number;
  kind: BrowserRecoveryKind;
  strategy: string;
  resolved: boolean;
  autoRetryBlocked?: boolean;
  detail: string;
  timestamp: number;
}

export type BrowserActionStatus =
  | "ok"
  | "stale_element"
  | "blocked_ssrf"
  | "approval_required"
  | "user_intervention_required"
  | "timeout"
  | "navigation_failed"
  | "error";

export interface BrowserActionResult {
  action: BrowserAction;
  status: BrowserActionStatus;
  verified: boolean;
  strategyUsed?: BrowserActionStrategy;
  elementIdentityVerified?: boolean;
  uncertainOutcome?: boolean;
  dialogDismissed?: string;
  sessionExpired?: boolean;
  message: string;
  beforeUrl: string;
  afterUrl: string;
  stateChanged: boolean;
  stateDiff?: BrowserStateDiff;
  extracted?: string;
  observation?: BrowserObservation;
  pendingApproval?: BrowserPendingApproval;
  intervention?: BrowserIntervention;
  durationMs: number;
}

export type BrowserTaskStatus =
  | "running"
  | "paused"
  | "awaiting_approval"
  | "awaiting_user"
  | "completed"
  | "partially_completed"
  | "blocked"
  | "failed"
  | "cancelled";

export interface BrowserCheckpoint {
  step: number;
  url: string;
  title: string;
  actionType: string;
  actionLabel: string;
  verified: boolean;
  stateChanged: boolean;
  timestamp: number;
}

export interface BrowserSourceEvidence {
  url: string;
  title: string;
  excerpt: string;
  verifiedAt: number;
}

export interface BrowserStreamState {
  taskId: string;
  sessionId?: string;
  status: BrowserTaskStatus;
  currentUrl?: string;
  currentTitle?: string;
  actionLabel?: string;
  step: number;
  maxSteps: number;
  tabs?: BrowserTabInfo[];
  steps: Array<{
    step: number;
    label: string;
    url?: string;
    status: "ok" | "warn" | "error" | "pending";
  }>;
  screenshotBase64?: string;
  pendingApproval?: {
    id: string;
    actionType: string;
    reason: string;
    url: string;
  };
  intervention?: BrowserIntervention;
  sources?: Array<{ url: string; title: string }>;
  planSteps?: BrowserPlanStep[];
  progressPercent?: number;
  recoveryCount?: number;
  clarification?: BrowserClarification;
  visionMode: "dom-accessibility" | "multimodal";
}

export const browserCardPayloadSchema = z.object({
  taskId: z.string(),
  sessionId: z.string().optional(),
  status: z.enum([
    "running",
    "paused",
    "awaiting_approval",
    "awaiting_user",
    "completed",
    "partially_completed",
    "blocked",
    "failed",
    "cancelled",
  ]),
  outcomeKind: z
    .enum([
      "completed",
      "partially_completed",
      "blocked",
      "paused",
      "cancelled",
      "failed",
      "awaiting_approval",
      "awaiting_user",
    ])
    .optional(),
  goal: z.string().optional(),
  currentUrl: z.string().optional(),
  currentTitle: z.string().optional(),
  step: z.number().int().min(0),
  maxSteps: z.number().int().min(1),
  summary: z.string().optional(),
  steps: z
    .array(
      z.object({
        step: z.number(),
        label: z.string(),
        url: z.string().optional(),
        status: z.enum(["ok", "warn", "error", "pending"]).default("ok"),
      }),
    )
    .default([]),
  sources: z
    .array(
      z.object({
        url: z.string(),
        title: z.string(),
      }),
    )
    .default([]),
  screenshotBase64: z.string().max(BROWSER_MAX_SCREENSHOT_BASE64).optional(),
  pendingApproval: z
    .object({
      id: z.string(),
      actionType: z.string(),
      reason: z.string(),
      url: z.string(),
    })
    .optional(),
  intervention: z
    .object({
      kind: z.enum(["auth_required", "captcha_detected", "mfa_required"]),
      message: z.string(),
      url: z.string(),
    })
    .optional(),
  durationMs: z.number().optional(),
  visionMode: z.enum(["dom-accessibility", "multimodal"]).optional(),
  planSteps: z.array(browserPlanStepSchema).max(8).optional(),
  successCriteria: z.array(browserSuccessCriterionSchema).max(6).optional(),
  progressPercent: z.number().int().min(0).max(100).optional(),
  recoveryCount: z.number().int().min(0).max(100).optional(),
  clarification: browserClarificationSchema.optional(),
});

export type BrowserCardPayload = z.infer<typeof browserCardPayloadSchema>;

/**
 * Verifies model multimodal capability before enabling screenshot-based reasoning.
 * Currently our Workers AI adapter (`src/server/workers-ai.ts`) accepts text-only
 * `Turn.content: string`, so browser reasoning uses compact DOM + accessibility
 * observations by default while still capturing real screenshots for UI preview.
 */
export function getBrowserVisionCapability(): {
  modelDeclaresVision: boolean;
  adapterSupportsImages: boolean;
  enabled: boolean;
  mode: "dom-accessibility" | "multimodal";
} {
  const qwen = WORKERS_AI_MODELS[0];
  const modelDeclaresVision = Boolean(
    qwen?.capabilities.vision &&
      qwen.capabilities.inputModalities?.includes("image"),
  );
  // Adapter now supports validated bounded `image_url` data URIs for Qwen 3.8 27B.
  // Remains opt-in via ORIVELO_BROWSER_VISION=1 until verified live on Workers AI
  // so DOM+accessibility stays the reliable, low-neuron default fallback.
  const adapterSupportsImages = true;
  const enabled =
    typeof process !== "undefined" &&
    process.env?.ORIVELO_BROWSER_VISION === "1";
  return {
    modelDeclaresVision,
    adapterSupportsImages,
    enabled,
    mode:
      modelDeclaresVision && adapterSupportsImages && enabled
        ? "multimodal"
        : "dom-accessibility",
  };
}

const INTERACTIVE_ACTION_RE =
  /\b(?:click|tap|press|fill|type|enter|select|choose|submit|scroll|navigate|go\s+back|go\s+forward|reload|open\s+(?:a\s+)?tab|new\s+tab|switch\s+tab|close\s+tab|screenshot|capture|take\s+a\s+screenshot|dynamic|javascript[\s-]rendered|spa|interactive|form|dropdown|open\s+the\s+website|browse\s+the\s+web|use\s+(?:the\s+)?browser|live\s+browser|check\s+in\s+browser)\b/i;

const SCREENSHOT_RE = /\b(?:screenshot|capture|screen\s*shot|visual\s+preview|show\s+me\s+the\s+page)\b/i;

const EXPLICIT_OFFLINE_RE =
  /\b(?:offline|without (?:web|search|browsing)|(?:do not|don't|never) (?:browse|search)|no (?:web|search))\b/i;

const TRAILING_URL_PUNCT_RE = /[.,;:!\]}>"'”’।॥。！？、]+$/;

/**
 * Sanitizes a raw URL candidate by stripping sentence-ending punctuation
 * (preserving balanced parentheses like Wikipedia articles), rejecting
 * malformed URLs, and normalizing trailing standalone sentence `?`.
 */
export function sanitizeUrlCandidate(raw: string): string | null {
  let candidate = raw.trim();
  if (!candidate) return null;
  candidate = candidate.replace(/^[<("['“‘]+/, "");

  // Strip unmatched trailing punctuation while preserving balanced parentheses.
  while (candidate.length > 0) {
    if (TRAILING_URL_PUNCT_RE.test(candidate)) {
      candidate = candidate.replace(TRAILING_URL_PUNCT_RE, "");
      continue;
    }
    if (candidate.endsWith(")")) {
      const opens = (candidate.match(/\(/g) ?? []).length;
      const closes = (candidate.match(/\)/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith("?")) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }

  if (!/^https?:\/\/[^\s<>"']+$/i.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || !parsed.hostname.includes(".")) {
      // Allow localhost for upstream validators to explicitly reject with SSRF error.
      if (parsed.hostname !== "localhost") return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts, cleans, validates, and deduplicates HTTP(S) URLs from free-form text.
 */
export function extractCleanUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const clean = sanitizeUrlCandidate(m);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export interface PageErrorDetection {
  isError: boolean;
  kind?: "http_error" | "soft_404" | "unavailable" | "rate_limited" | "forbidden";
  message?: string;
}

const SOFT_404_TITLE_RE =
  /^(?:error\s*)?(?:404|410)\b|\b(?:page\s+not\s+found|file\s+not\s+found|not\s+found\s*[-|—]|this\s+page\s+(?:doesn'?t|does\s+not)\s+exist|cannot\s+be\s+found|could\s+not\s+be\s+found|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+time[\s-]?out|access\s+denied|account\s+suspended|domain\s+(?:is\s+)?for\s+sale|site\s+not\s+found|this\s+site\s+can'?t\s+be\s+reached|err_name_not_resolved)\b/i;

const SOFT_404_BODY_RE =
  /\b(?:the\s+requested\s+url\s+was\s+not\s+found|the\s+page\s+you\s+(?:are\s+looking\s+for|requested)\s+(?:could\s+not\s+be\s+found|doesn'?t\s+exist|does\s+not\s+exist|was\s+moved\s+or\s+deleted)|we\s+couldn'?t\s+find\s+(?:that|this|the)\s+page|sorry,?\s+(?:this|that)\s+page\s+(?:doesn'?t|does\s+not)\s+exist|this\s+domain\s+is\s+for\s+sale|this\s+account\s+has\s+been\s+suspended|no\s+such\s+website|website\s+(?:is\s+)?temporarily\s+unavailable|currently\s+unavailable\s+due\s+to\s+maintenance)\b/i;

const DOC_REFERENCE_RE =
  /\b(?:http\s+status\s+code|mdn\s+web\s+docs|rfc\s+\d+|mozilla\.org|developer\.mozilla\.org|http\s+response\s+status)\b/i;

/**
 * Detects hard HTTP errors (4xx/5xx), soft 404 pages (HTTP 200 with error content),
 * parked/suspended domains, and unavailable sites without flagging legitimate docs.
 */
export function detectPageError(input: {
  status?: number;
  title?: string;
  text?: string;
  url?: string;
}): PageErrorDetection {
  const status = typeof input.status === "number" ? input.status : 0;
  const title = (input.title ?? "").trim();
  const text = (input.text ?? "").trim();
  const url = (input.url ?? "").trim();

  if (status >= 400) {
    if (status === 429) {
      return {
        isError: true,
        kind: "rate_limited",
        message: `Website returned HTTP ${status} (rate limited).`,
      };
    }
    if (status === 401 || status === 403) {
      return {
        isError: true,
        kind: "forbidden",
        message: `Website denied access (HTTP ${status}).`,
      };
    }
    if (status === 404 || status === 410) {
      return {
        isError: true,
        kind: "http_error",
        message: `Page not found (HTTP ${status}).`,
      };
    }
    return {
      isError: true,
      kind: status >= 500 ? "unavailable" : "http_error",
      message: `Website returned HTTP ${status}.`,
    };
  }

  // Avoid false positives on real technical docs explaining HTTP 404/500 codes.
  const isDocRef =
    DOC_REFERENCE_RE.test(url) ||
    (text.length > 900 && DOC_REFERENCE_RE.test(`${title} ${text.slice(0, 400)}`));
  if (isDocRef) {
    return { isError: false };
  }

  if (title && SOFT_404_TITLE_RE.test(title) && text.length < 1800) {
    return {
      isError: true,
      kind: "soft_404",
      message: `Page appears to be an error or missing page ("${title.slice(0, 80)}").`,
    };
  }

  const bodySample = text.slice(0, 900);
  if (bodySample && text.length < 1400 && SOFT_404_BODY_RE.test(bodySample)) {
    return {
      isError: true,
      kind: "soft_404",
      message: "Page content indicates the requested page does not exist or is unavailable.",
    };
  }

  return { isError: false };
}

/**
 * 4-tier deterministic routing classifier:
 * 1. `normal`  — zero web/browser cost
 * 2. `search`  — Tavily web search
 * 3. `extract` — lightweight SSRF-safe HTTP extraction (fast, no Chromium)
 * 4. `browser` — full Cloudflare Browser Run session (dynamic JS / interactive / screenshot)
 */
export function classifyBrowserRoute(
  prompt: string,
  options: { hasFiles?: boolean; browserEnabled?: boolean } = {},
): BrowserRouteDecision {
  const text = prompt.trim();
  if (!text || options.hasFiles || EXPLICIT_OFFLINE_RE.test(text)) {
    return {
      mode: "normal",
      urls: [],
      reason: "Answered directly without web or browser access.",
      needsScreenshot: false,
      needsInteraction: false,
    };
  }

  const urls = extractCleanUrls(text);
  const needsScreenshot = SCREENSHOT_RE.test(text);
  const needsInteraction = INTERACTIVE_ACTION_RE.test(text);
  const intent = researchIntent(text);

  if (!intent && !urls.length) {
    return {
      mode: "normal",
      urls: [],
      reason: "Direct conversational or reasoning task.",
      needsScreenshot: false,
      needsInteraction: false,
    };
  }

  if (urls.length > 0) {
    if (needsInteraction || needsScreenshot) {
      return {
        mode: "browser",
        urls,
        reason: needsScreenshot
          ? "Visual screenshot capture requires a real Chromium browser."
          : "Interactive navigation or page action requires a real browser session.",
        needsScreenshot,
        needsInteraction,
      };
    }
    return {
      mode: "extract",
      urls,
      reason:
        "Lightweight HTTP extraction tried first; escalates to Chromium only if JS rendering is needed.",
      needsScreenshot: false,
      needsInteraction: false,
    };
  }

  if (intent?.browser || needsScreenshot) {
    return {
      mode: options.browserEnabled === false ? "search" : "browser",
      urls: [],
      reason:
        options.browserEnabled === false
          ? "Browser disabled; falling back to web search."
          : "Multi-step browsing or screenshot task routed to real Browser Run.",
      needsScreenshot,
      needsInteraction: true,
    };
  }

  return {
    mode: "search",
    urls: [],
    reason: "Web search is faster and cheaper than launching a browser.",
    needsScreenshot: false,
    needsInteraction: false,
  };
}

const SENSITIVE_TEXT_RE =
  /\b(?:buy|purchase|checkout|pay|payment|place\s+order|confirm\s+order|transfer|send\s+money|delete|remove\s+account|deactivate|close\s+account|unsubscribe|cancel\s+subscription|submit|send\s+message|post\s+comment|publish|deploy|sign\s+in|log\s+in|login|sign\s+up|register|create\s+account|upload|grant\s+access|authorize)\b/i;

const SENSITIVE_FIELD_RE =
  /\b(?:password|passwd|pwd|passcode|pin|otp|2fa|mfa|verification\s+code|totp|secret|token|api[_\s-]?key|card[_\s-]?number|ccnum|cvv|cvc|iban|routing|ssn|tax\s*id|billing)\b/i;

const SENSITIVE_URL_RE =
  /\/(?:checkout|payment|billing|pay|order|purchase|login|signin|sign-in|auth|oauth|logout|delete|remove|unsubscribe|deactivate|settings\/security|admin)(?:\/|$|\?|#)/i;

const SENSITIVE_QUERY_ACTION_RE =
  /[?&](?:action|op|cmd|method)=(?:delete|remove|destroy|unsubscribe|logout|pay|checkout|purchase|transfer|confirm|reset|deactivate)/i;

/**
 * Determines whether a planned browser action is sensitive or irreversible
 * and therefore requires explicit user approval before execution.
 */
export function classifySensitiveAction(
  action: BrowserAction,
  observation?: Pick<BrowserObservation, "url" | "interactiveElements" | "forms">,
): { sensitive: boolean; reason: string } {
  const findElement = () => {
    if (!observation) return undefined;
    if ("ref" in action && action.ref) {
      return observation.interactiveElements.find((e) => e.ref === action.ref);
    }
    if ("text" in action && action.text) {
      const lower = action.text.trim().toLowerCase();
      return observation.interactiveElements.find(
        (e) => e.name.trim().toLowerCase() === lower,
      );
    }
    return undefined;
  };

  if (action.type === "navigate" || (action.type === "open_tab" && action.url)) {
    const targetUrl = action.url ?? "";
    if (
      SENSITIVE_QUERY_ACTION_RE.test(targetUrl) ||
      /\/(?:delete|remove|unsubscribe|deactivate|logout|checkout\/confirm|order\/confirm|pay\/confirm)(?:\/|$|\?|#)/i.test(
        targetUrl,
      )
    ) {
      return {
        sensitive: true,
        reason: "Navigating to a destructive, checkout confirmation, or logout URL requires your approval.",
      };
    }
  }

  if (action.type === "type") {
    const el = findElement();
    const selectorHint = action.selector ?? "";
    if (
      el?.type === "password" ||
      el?.sensitive ||
      (el && SENSITIVE_FIELD_RE.test(`${el.name} ${el.type ?? ""}`)) ||
      (selectorHint && SENSITIVE_FIELD_RE.test(selectorHint)) ||
      /type\s*=\s*["']?password/i.test(selectorHint)
    ) {
      return {
        sensitive: true,
        reason: "Entering data into a password, payment, or sensitive credential field requires your approval.",
      };
    }
    if (action.submit && observation && (SENSITIVE_URL_RE.test(observation.url) || SENSITIVE_QUERY_ACTION_RE.test(observation.url))) {
      return {
        sensitive: true,
        reason: "Submitting a form on an authentication, billing, or account page requires your approval.",
      };
    }
    if (observation?.forms.some((f) => f.hasPaymentField || f.hasPassword) && action.submit) {
      return {
        sensitive: true,
        reason: "Submitting a form containing password or payment fields requires your approval.",
      };
    }
  }

  if (action.type === "click_at") {
    const desc = (action.description ?? "").trim();
    if (desc && SENSITIVE_TEXT_RE.test(desc)) {
      return {
        sensitive: true,
        reason: `Visual click "${desc.slice(0, 60)}" may trigger a sensitive or irreversible action.`,
      };
    }
    if (observation && (SENSITIVE_URL_RE.test(observation.url) || SENSITIVE_QUERY_ACTION_RE.test(observation.url))) {
      return {
        sensitive: true,
        reason: "Visual coordinate clicking on an authentication, billing, or account page requires approval.",
      };
    }
  }

  if (action.type === "click") {
    const el = findElement();
    const label = `${el?.name ?? ""} ${action.text ?? ""} ${action.selector ?? ""}`.trim();
    if (el?.sensitive || SENSITIVE_TEXT_RE.test(label)) {
      return {
        sensitive: true,
        reason: `Clicking "${label.slice(0, 60) || "control"}" may trigger a sensitive or irreversible action.`,
      };
    }
    if (el?.href && (SENSITIVE_URL_RE.test(el.href) || SENSITIVE_QUERY_ACTION_RE.test(el.href))) {
      return {
        sensitive: true,
        reason: "Following an authentication, checkout, or account-modification link requires your approval.",
      };
    }
  }

  if (action.type === "press_key" && (action.key === "Enter" || action.key === "Space") && observation) {
    if (
      SENSITIVE_URL_RE.test(observation.url) ||
      SENSITIVE_QUERY_ACTION_RE.test(observation.url) ||
      observation.forms.some((f) => f.hasPassword || f.hasPaymentField)
    ) {
      return {
        sensitive: true,
        reason: `Pressing ${action.key} may trigger or submit a sensitive authentication or payment action.`,
      };
    }
  }

  return { sensitive: false, reason: "" };
}

/**
 * Detects CAPTCHA, anti-bot gates, MFA prompts, or login walls so the agent
 * stops and hands control to the user — never attempting bypass or solving.
 */
export function detectUserIntervention(
  obs: Pick<BrowserObservation, "url" | "title" | "visibleText" | "forms">,
): BrowserIntervention | null {
  const sample = `${obs.title}\n${obs.visibleText.slice(0, 1800)}`;

  // Detect Google's automated-traffic / sorry anti-bot page immediately without bypass.
  if (
    /https?:\/\/(?:www\.)?google\.[a-z.]+\/sorry\b/i.test(obs.url) ||
    /\b(?:unusual traffic from your computer network|our systems have detected unusual traffic)\b/i.test(
      sample,
    )
  ) {
    return {
      kind: "captcha_detected",
      message:
        "Google displayed an unusual-traffic verification check. Orivelo never bypasses CAPTCHA or anti-bot gates — use Tavily web search fallback or complete verification manually.",
      url: obs.url,
    };
  }

  if (
    /\b(?:recaptcha|hcaptcha|turnstile|verify you are human|are you a robot|i'?m not a robot|checking your browser before accessing|cf-challenge|security check to access|complete the captcha|attention required! \| cloudflare|ddos protection by)\b/i.test(
      sample,
    )
  ) {
    return {
      kind: "captcha_detected",
      message:
        "This site presented a human-verification or CAPTCHA check. Complete it directly in your browser to continue — Orivelo never bypasses anti-bot gates.",
      url: obs.url,
    };
  }

  if (
    /\b(?:two-factor|2-step verification|multi-factor|enter (?:the )?(?:6-digit|verification|one-time|otp) code|authenticator app|approve sign-in)\b/i.test(
      sample,
    )
  ) {
    return {
      kind: "mfa_required",
      message:
        "This site requires multi-factor authentication (MFA/OTP). Please complete verification directly before continuing.",
      url: obs.url,
    };
  }

  const looksLikeLoginUrl = /\/(?:login|signin|sign-in|sso|oauth\/authorize)(?:\/|$|\?)/i.test(
    obs.url,
  );
  const hasPasswordForm = obs.forms.some((f) => f.hasPassword);
  if (
    (looksLikeLoginUrl && hasPasswordForm) ||
    (hasPasswordForm &&
      /\b(?:sign in to continue|log in to continue|please log in|authentication required|session expired)\b/i.test(
        sample,
      ))
  ) {
    return {
      kind: "auth_required",
      message:
        "This page requires signing in. For your security, enter credentials directly yourself instead of sharing them in chat.",
      url: obs.url,
    };
  }

  return null;
}

/**
 * Deterministic signature used for duplicate-action detection and loop prevention.
 */
export function browserActionSignature(action: BrowserAction, url: string): string {
  const normUrl = url.split("#")[0];
  switch (action.type) {
    case "navigate":
      return `navigate:${action.url.split("#")[0]}`;
    case "click":
      return `click:${normUrl}:${action.ref ?? action.selector ?? action.text?.toLowerCase() ?? ""}`;
    case "click_at":
      return `click_at:${normUrl}:${Math.round(action.x / 8)}:${Math.round(action.y / 8)}:${action.normalized ? 1 : 0}`;
    case "type":
      return `type:${normUrl}:${action.ref ?? action.selector ?? ""}:${action.text.length}:${action.submit ? 1 : 0}`;
    case "scroll":
      return `scroll:${normUrl}:${action.direction}:${action.amount ?? 0}`;
    case "press_key":
      return `key:${normUrl}:${action.key}`;
    case "select_option":
      return `select:${normUrl}:${action.ref ?? action.selector ?? ""}:${action.value ?? action.label ?? ""}`;
    case "open_tab":
      return `open_tab:${action.url ?? ""}`;
    case "switch_tab":
      return `switch_tab:${action.tabId}`;
    case "close_tab":
      return `close_tab:${action.tabId ?? "active"}`;
    case "extract":
      return `extract:${normUrl}:${action.scope}`;
    case "screenshot":
      return `screenshot:${normUrl}:${action.fullPage ? 1 : 0}`;
    case "wait_for_element":
      return `wait:${normUrl}:${action.ref ?? action.selector ?? action.text ?? ""}`;
    default:
      return `${action.type}:${normUrl}`;
  }
}

export function describeBrowserAction(action: BrowserAction): string {
  switch (action.type) {
    case "navigate":
      return `Navigating to ${safeHostLabel(action.url)}`;
    case "observe":
      return "Inspecting page state";
    case "click":
      return action.text
        ? `Clicking "${action.text.slice(0, 48)}"`
        : `Clicking element ${action.ref ?? action.selector ?? ""}`.trim();
    case "click_at":
      return action.description
        ? `Clicking visual target "${action.description.slice(0, 40)}"`
        : `Clicking coordinates (${Math.round(action.x)}, ${Math.round(action.y)})`;
    case "type":
      return action.submit
        ? `Entering text into ${action.ref ?? action.selector ?? "field"} and submitting`
        : `Entering text into ${action.ref ?? action.selector ?? "field"}`;
    case "scroll":
      return `Scrolling ${action.direction}`;
    case "press_key":
      return `Pressing ${action.key}`;
    case "select_option":
      return `Selecting option "${(action.label ?? action.value ?? "").slice(0, 40)}"`;
    case "open_tab":
      return action.url ? `Opening tab: ${safeHostLabel(action.url)}` : "Opening new tab";
    case "switch_tab":
      return `Switching to tab ${action.tabId}`;
    case "close_tab":
      return `Closing tab ${action.tabId ?? ""}`.trim();
    case "go_back":
      return "Going back";
    case "go_forward":
      return "Going forward";
    case "reload":
      return "Reloading page";
    case "wait_for_element":
      return `Waiting for ${action.text ?? action.ref ?? action.selector ?? "element"}`;
    case "extract":
      return `Extracting ${action.scope} content`;
    case "screenshot":
      return "Capturing screenshot";
  }
}

export function safeHostLabel(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return raw.slice(0, 60);
  }
}

const CONSEQUENTIAL_TEXT_RE =
  /\b(?:buy|purchase|checkout|pay|payment|place\s+order|confirm|transfer|send|post|publish|submit|delete|remove|deactivate|unsubscribe|cancel\s+subscription|save\s+changes|apply|register|create\s+account|upload|authorize|grant\s+access|deploy)\b/i;

/**
 * Classifies actions whose side effects could be consequential if replayed
 * after a timeout or uncertain outcome. Self-recovery MUST never auto-replay these.
 */
export function isConsequentialAction(
  action: BrowserAction,
  observation?: Pick<BrowserObservation, "url" | "interactiveElements" | "forms">,
): boolean {
  if (action.type === "type" && action.submit) return true;
  if (action.type === "click") {
    const el =
      action.ref && observation
        ? observation.interactiveElements.find((e) => e.ref === action.ref)
        : undefined;
    const label = `${el?.name ?? ""} ${action.text ?? ""} ${action.selector ?? ""}`.trim();
    if (el?.type === "submit" || CONSEQUENTIAL_TEXT_RE.test(label)) return true;
    if (observation && SENSITIVE_URL_RE.test(observation.url)) return true;
  }
  if (action.type === "click_at") {
    if (action.description && CONSEQUENTIAL_TEXT_RE.test(action.description)) return true;
    if (observation && SENSITIVE_URL_RE.test(observation.url)) return true;
  }
  if (action.type === "press_key" && (action.key === "Enter" || action.key === "Space")) {
    if (observation && (observation.forms.length > 0 || SENSITIVE_URL_RE.test(observation.url))) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a structured plan into unique IDs with valid acyclic dependencies.
 */
export function normalizePlanSteps(
  raw: Array<Partial<BrowserPlanStep> & { title: string }>,
  maxSteps = 8,
): BrowserPlanStep[] {
  const limited = raw.slice(0, maxSteps);
  const usedIds = new Set<string>();
  const steps: BrowserPlanStep[] = limited.map((item, idx) => {
    const candidate = (item.id ?? `s${idx + 1}`).trim().slice(0, 24) || `s${idx + 1}`;
    let id = candidate;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${candidate.slice(0, 20)}_${suffix++}`;
    }
    usedIds.add(id);
    const status = BROWSER_PLAN_STATUSES.includes(item.status as BrowserPlanStep["status"])
      ? (item.status as BrowserPlanStep["status"])
      : "pending";
    return {
      id,
      title: item.title.trim().slice(0, 120),
      status,
      ...(item.dependsOn?.length ? { dependsOn: item.dependsOn } : {}),
      ...(item.targetUrl ? { targetUrl: item.targetUrl.slice(0, 300) } : {}),
      ...(item.tabId && /^t\d{1,2}$/.test(item.tabId) ? { tabId: item.tabId } : {}),
      ...(item.note ? { note: item.note.slice(0, 160) } : {}),
    };
  });

  // Drop missing, self, or forward-cycle dependencies cleanly.
  const indexById = new Map(steps.map((s, i) => [s.id, i]));
  return steps.map((s, idx) => {
    if (!s.dependsOn?.length) return s;
    const validDeps = s.dependsOn.filter((dep) => {
      const depIdx = indexById.get(dep);
      return depIdx !== undefined && depIdx !== idx && depIdx < idx;
    });
    if (!validDeps.length) {
      const { dependsOn: _ignored, ...rest } = s;
      void _ignored;
      return rest;
    }
    return { ...s, dependsOn: [...new Set(validDeps)].slice(0, 4) };
  });
}

export function computePlanProgress(steps: readonly BrowserPlanStep[]): {
  total: number;
  completed: number;
  inProgress: number;
  blocked: number;
  pending: number;
  skipped: number;
  percent: number;
} {
  const counts = {
    total: steps.length,
    completed: 0,
    inProgress: 0,
    blocked: 0,
    pending: 0,
    skipped: 0,
    percent: 0,
  };
  for (const s of steps) {
    if (s.status === "completed") counts.completed += 1;
    else if (s.status === "in_progress") counts.inProgress += 1;
    else if (s.status === "blocked") counts.blocked += 1;
    else if (s.status === "skipped") counts.skipped += 1;
    else counts.pending += 1;
  }
  if (counts.total > 0) {
    const doneCount = counts.completed + counts.skipped;
    counts.percent = Math.min(100, Math.round((doneCount / counts.total) * 100));
  }
  return counts;
}

export function getNextExecutableStep(
  steps: readonly BrowserPlanStep[],
): BrowserPlanStep | undefined {
  const doneIds = new Set(
    steps
      .filter((s) => s.status === "completed" || s.status === "skipped")
      .map((s) => s.id),
  );
  return (
    steps.find((s) => s.status === "in_progress") ??
    steps.find(
      (s) =>
        s.status === "pending" &&
        (!s.dependsOn?.length || s.dependsOn.every((dep) => doneIds.has(dep))),
    )
  );
}

/**
 * Computes a compact state fingerprint so repeated unchanged observations
 * do not burn extra Qwen context tokens or cause redundant loops.
 */
export function computeObservationFingerprint(
  obs: Pick<
    BrowserObservation,
    "url" | "title" | "scrollY" | "visibleText" | "interactiveElements" | "pageIntel" | "activeTabId"
  >,
): string {
  const head = obs.visibleText.slice(0, 120);
  const elCount = obs.interactiveElements.length;
  const dlg = obs.pageIntel?.hasDialogs ? 1 : 0;
  const loading = obs.pageIntel?.isLoading ? 1 : 0;
  return `${obs.activeTabId}|${obs.url}|${obs.title.slice(0, 60)}|${Math.round(obs.scrollY / 40)}|${obs.visibleText.length}|${elCount}|${dlg}|${loading}|${head.length}`;
}

const DEICTIC_AMBIGUOUS_RE =
  /^(?:please\s+)?(?:click|tap|press|submit|open|fill|select|choose|delete|buy|purchase)\s+(?:it|that|this|the\s+(?:button|link|form|item|option|one|tab|page))(?:\s+now)?[.!?]*$/i;

/**
 * Detects genuinely ambiguous browser requests that lack a URL or target
 * so the agent asks a concise clarification instead of guessing blindly.
 */
export function detectAmbiguousGoal(
  goal: string,
  startUrls: readonly string[] = [],
): { ambiguous: boolean; clarification?: BrowserClarification } {
  const trimmed = goal.trim();
  if (!trimmed) {
    return {
      ambiguous: true,
      clarification: {
        reason: "No goal was provided.",
        question: "What website and outcome would you like Orivelo to handle?",
      },
    };
  }
  if (startUrls.length === 0 && DEICTIC_AMBIGUOUS_RE.test(trimmed)) {
    return {
      ambiguous: true,
      clarification: {
        reason: "Target website and element are unspecified.",
        question: "Which website URL and specific control or action should I use?",
        options: ["Provide the HTTPS URL and element label", "Search the web instead"],
      },
    };
  }
  return { ambiguous: false };
}
