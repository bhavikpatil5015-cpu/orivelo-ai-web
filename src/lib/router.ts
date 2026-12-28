/**
 * Orivelo AI — Deterministic Intent Router
 *
 * Classifies prompts instantaneously with zero extra model calls.
 * Routes between Assistant (direct chat/reasoning/research) and Agent
 * (sequential planning/research/task processing directly in chat).
 */

import type { Mode } from "./workspace.ts";

export type IntentRoute = "assistant" | "agent";

export interface RouteDecision {
  intent: IntentRoute;
  executionMode: Mode;
  label: string;
  reason: string;
}

const AGENT_PATTERNS: RegExp[] = [
  /\b(step[\s-]by[\s-]step|plan|roadmap|milestones|checklist|workflow|strategy|architecture\s+plan|break\s+down|decompose|compare|analyze|analyse|audit|review\s+this|summarize\s+the\s+attached|research\s+plan|launch\s+plan|proposal|specification|prd|technical\s+spec)\b/i,
  /\b(plan|roadmap|checklist|steps?|research|analysis|compare|review|summary)\b.*\b(banao|banado|karo|do|chahiye|batao)\b/i,
  /\b(step[\s-]by[\s-]step|detail\s+mein|vistar\s+se|poora\s+plan|pura\s+plan)\b/i,
  /(योजना|रोडमैप|चरण|चेकलिस्ट|विश्लेषण|तुलना|समीक्षा|रणनीति|प्रस्ताव|યોજના|રોડમેપ|વિશ્લેષણ|તુલના|સમીક્ષા|পরিকল্পনা|বিশ্লেষণ|திட்டம்|பகுப்பாய்வு|ప్రణాళిక|విశ్లేషణ|योजने|ആസൂത്രണം)/u,
];

const SIMPLE_QA_PATTERNS: RegExp[] = [
  /^(hi|hello|hey|namaste|नमस्ते|નમસ્તે|नमस्कार|নমস্কার|வணக்கம்|నమస్కారం|hola|bonjour|hallo|ciao|konnichiwa|annyeong|merhaba|salaam|yo|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|shukriya|dhanyawad|aabhar|આભાર|धन्यवाद)[\s!.?]*$/i,
  /^(what\s+is|what's|who\s+is|why\s+is|when\s+did|define|explain\s+briefly|kya\s+hai|matlab\s+kya|su\s+che|shu\s+che)\b/i,
];

const EXPLICIT_OFFLINE_RE =
  /\b(?:offline|without (?:web|search|browsing)|(?:do not|don't|never) (?:browse|search)|no (?:web|search)|research plan|research workflow)\b/i;

const EXPLICIT_SEARCH_RE =
  /\b(?:search (?:the )?(?:web|online|for)|web search|(?:^(?:please\s+|can you\s+)?look up\b|look up\s+(?:the\s+)?(?:latest|current|recent|today))|find sources(?!\s+of\b)|latest (?:news|updates|prices?|version|release|score|results?)|current (?:price|weather|news|ceo|president|prime\s+minister|version|score|status|exchange\s+rate)|(?:today'?s|today|live)\s+(?:news|weather|prices?|rates?|scores?|exchange\s+rate|cricket\s+score|ipl\s+score)|(?:weather|forecast|temperature)\b.{0,30}\b(?:today|now|tonight|tomorrow|this\s+week|in\s+[a-z]{3,})|(?:gold|silver|petrol|diesel|dollar|usd|inr|euro|bitcoin|btc|eth|ethereum|stock|share)\s+(?:rate|price)s?\s+(?:today|now|live)|(?:cricket|ipl|football|match)\s+(?:live\s+)?score|recent (?:news|updates|events|release|developments)|research\s+(?!workflow|plan|notes|paper|method|methodology|methods|proposal|topic|question|essay|summary|outline|design|skills?|guide|framework|template|strategy|ethics|bias|gap|objective|hypothesis|sample|study|problem|process)\b|with citations|search karo|aaj k[ia] (?:khabar|news|taza|taaza|rate|price|mausam)|mausam (?:kaisa|batao|today|abhi)|taaza khabar|taza khabar)\b|वेब पर खोज|आज की खबर|ताज़ा खबर|आज का मौसम/i;

const BROWSER_RE =
  /\b(?:deep research|browse the web|open the website|take a screenshot)\b/i;

export function researchIntent(p: string) {
  if (EXPLICIT_OFFLINE_RE.test(p)) return;
  const urls = [
    ...new Set(
      (p.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((u) =>
        u.replace(/[.,)]+$/, ""),
      ),
    ),
  ];
  const browser =
    BROWSER_RE.test(p) ||
    (!!urls.length &&
      /\b(browse|visit|screenshot|scroll|click|read|open|compare|summari[sz]e|analy[sz]e|extract|inspect|check)\b/i.test(
        p,
      ));
  if (!browser && !EXPLICIT_SEARCH_RE.test(p)) return;
  return { urls, browser: browser || urls.length > 0 };
}

export function routeIntent(
  prompt: string,
  options: {
    hasFiles?: boolean;
  } = {},
): RouteDecision {
  const text = prompt.trim();
  const { hasFiles = false } = options;

  if (!text) {
    return {
      intent: "assistant",
      executionMode: "assistant",
      label: "Assistant",
      reason: "Waiting for prompt",
    };
  }

  const research = researchIntent(text);
  if (research) {
    return {
      intent: "agent",
      executionMode: "agent",
      label: research.browser ? "Research · Browser" : "Research · Web Search",
      reason: research.browser
        ? "Read approved public documentation pages"
        : "Search public sources via Tavily",
    };
  }

  if (
    !hasFiles &&
    text.length < 90 &&
    SIMPLE_QA_PATTERNS.some((p) => p.test(text))
  ) {
    return {
      intent: "assistant",
      executionMode: "assistant",
      label: "Assistant",
      reason: "Direct question or greeting",
    };
  }

  if (hasFiles || text.length > 420 || AGENT_PATTERNS.some((p) => p.test(text))) {
    return {
      intent: "agent",
      executionMode: "agent",
      label: "Agent",
      reason: hasFiles
        ? "Attached file analysis routed to structured Agent mode"
        : "Multi-step or structured planning request",
    };
  }

  return {
    intent: "assistant",
    executionMode: "assistant",
    label: "Assistant",
    reason: "General conversation or focused question",
  };
}
