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
  /^(?:please\s+|can you\s+)?google\s+(?!(?:cloud|docs|drive|sheets|chrome|android|workspace|account|pixel|maps|gemini|ai\s+studio|fonts|analytics|ads\s+policy)\b)\S+|\b(?:search (?:the )?(?:web|online|google|for)|google\s+(?:search|for)|web search|(?:look up\s+(?:the\s+)?(?:latest|current|recent|today))|find sources(?!\s+of\b)|latest (?:news|updates|prices?|version|release|score|results?)|current (?:price|weather|news|ceo|president|prime\s+minister|version|score|status|exchange\s+rate)|(?:today'?s|today|live)\s+(?:news|weather|prices?|rates?|scores?|exchange\s+rate|cricket\s+score|ipl\s+score)|(?:weather|forecast|temperature)\b.{0,30}\b(?:today|now|tonight|tomorrow|this\s+week|in\s+[a-z]{3,})|(?:gold|silver|petrol|diesel|dollar|usd|inr|euro|bitcoin|btc|eth|ethereum|stock|share)\s+(?:rate|price)s?\s+(?:today|now|live)|(?:cricket|ipl|football|match)\s+(?:live\s+)?score|recent (?:news|updates|events|release|developments)|research\s+(?!workflow|plan|notes|paper|method|methodology|methods|proposal|topic|question|essay|summary|outline|design|skills?|guide|framework|template|strategy|ethics|bias|gap|objective|hypothesis|sample|study|problem|process)\b|with citations|search karo|google karo|aaj k[ia] (?:khabar|news|taza|taaza|rate|price|mausam)|mausam (?:kaisa|batao|today|abhi)|taaza khabar|taza khabar)\b|^(?:please\s+|can you\s+)?look up\b|वेब पर खोज|गूगल पर खोज|ऑनलाइन खोज|आज की खबर|ताज़ा खबर|आज का मौसम|ગૂગલ પર શોધો|ઓનલાઇન શોધો|સર્ચ કરો/iu;


// Conservative automatic public-data lookup. Explicit offline intent wins;
// private/workspace lookups remain with the existing memory and tool engines.
const PUBLIC_DISCOVERY_RE =
  /\b(?:find|recommend|suggest|show|list|compare|where (?:can|should|to)|best|top|cheapest|affordable|dhundo|dikhao|batao)\b/i;
const PUBLIC_ENTITY_RE =
  /\b(?:products?|shoes?|sneakers?|laptops?|phones?|monitors?|restaurants?|hotels?|flights?|trains?|jobs?|events?|movies?|tickets?|shops?|stores?|dealers?|clinics?|hospitals?|courses?|books?|scholarships?|services?|places?|destinations?|deals?)\b|जूते|होटल|दुकान|फ्लाइट|ટ્રેન|હોટેલ|દુકાન/iu;
const LIVE_DATA_RE =
  /\b(?:price|prices|pricing|cost|costs|availability|available|in stock|on sale|opening hours|schedule|showtimes|exchange rate|forecast|latest|current|today|tonight|tomorrow|near me|nearby|on road|on-road|discount|offers?|reviews?|ratings?)\b|(?:₹|rs\.?|inr|\$|usd|€|£)\s*[\d,]+|आज|अभी|कीमत|दाम|નજીક|આજે|ભાવ|kimat|kitne (?:ka|ki|ke)|aaj|abhi/iu;
const BUDGET_RE = /\b(?:under|below|within|budget|less than|up to|tak)\s*(?:₹|rs\.?|inr|\$|usd|€|£)?\s*[\d,]+/iu;
const PRIVATE_OR_CREATION_RE =
  /\b(?:my (?:account|bank|balance|transactions?|medical|health|records?|files?|documents?|repository|repo|code|database|messages?|emails?|calendar|password|address)|our (?:repo|database|code|project)|private|secret|credential|password|api[ _-]?key|access token|bearer|cookie|saved memory|attached|attachment|source code|debug|function|algorithm|regex|write|draft|generate|implement|build|create|design|delete|send|publish|deploy|install|transfer|pay|purchase|book|reserve)\b|[@\x60\n]/iu;

/** Recognize discovery and fresh public facts without a provider/model call. */
export function needsPublicLookup(input: string): boolean {
  const p = input.trim();
  if (!p || p.length > 500 || EXPLICIT_OFFLINE_RE.test(p) || PRIVATE_OR_CREATION_RE.test(p)) return false;
  if (PUBLIC_DISCOVERY_RE.test(p) && (PUBLIC_ENTITY_RE.test(p) || BUDGET_RE.test(p))) return true;
  if (LIVE_DATA_RE.test(p) && PUBLIC_ENTITY_RE.test(p)) return true;
  // Multilingual budget discovery and real-world availability phrasing.
  return /\b(?:price|pricing|cost|rates?|availability|forecast|opening hours|showtimes|schedule|release date|exchange rate|latest version|current version)\b/iu.test(p)
    && (PUBLIC_DISCOVERY_RE.test(p) || /\b(?:what|how much|when|where|today|current|latest|official|kitna|kitne|kya)\b/iu.test(p));
}

const BROWSER_RE =
  /\b(?:deep research|browse the web|open the website|take a screenshot)\b/i;

function extractCleanUrlsLocal(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    let candidate = raw.trim().replace(/^[<("['“‘]+/, "");
    while (candidate.length > 0) {
      if (/[.,;:!\]}>"'”’।॥。！？、]+$/.test(candidate)) {
        candidate = candidate.replace(/[.,;:!\]}>"'”’।॥。！？、]+$/, "");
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
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (!parsed.hostname || (!parsed.hostname.includes(".") && parsed.hostname !== "localhost")) continue;
      const clean = parsed.toString();
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    } catch {
      continue;
    }
  }
  return out;
}

export function researchIntent(p: string, options: { allowImplicit?: boolean } = {}) {
  if (EXPLICIT_OFFLINE_RE.test(p)) return;
  const urls = extractCleanUrlsLocal(p);
  const browser =
    BROWSER_RE.test(p) ||
    (!!urls.length &&
      /\b(browse|visit|screenshot|scroll|click|read|open|compare|summari[sz]e|analy[sz]e|extract|inspect|check)\b/i.test(
        p,
      ));
  if (!browser && !EXPLICIT_SEARCH_RE.test(p) && (options.allowImplicit === false || !needsPublicLookup(p))) return;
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
