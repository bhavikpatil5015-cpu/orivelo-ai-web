/**
 * Orivelo AI — Lightweight Internal Capability & Skill Selector
 *
 * Activates only concise, task-relevant guidance inside Assistant and Agent
 * modes. Simple conversations stay fast with zero extra overhead.
 */

import { researchIntent } from "./router.ts";

export type InternalCapabilityId =
  | "research_engine"
  | "skills_engine"
  | "github_ops"
  | "testing";

export type InternalSkillId =
  | "research"
  | "coding"
  | "debugging"
  | "planning"
  | "writing"
  | "code_review";

export interface InternalSkill {
  id: InternalSkillId;
  label: string;
  instruction: string;
}

export const INTERNAL_SKILLS: Readonly<Record<InternalSkillId, InternalSkill>> = {
  research: {
    id: "research",
    label: "Research",
    instruction:
      "Cite ONLY verified source URLs from retrieved evidence. Distinguish primary/official facts from secondary claims or assumptions. Flag outdated or single-source limitations explicitly. Never invent URLs or facts.",
  },
  coding: {
    id: "coding",
    label: "Coding",
    instruction:
      "Provide clean, idiomatic, minimal, edge-case-safe code directly in chat as text only. Call out assumptions, types, error handling, and security checks. Never claim code was executed or tested.",
  },
  debugging: {
    id: "debugging",
    label: "Debugging",
    instruction:
      "Trace the most likely root cause(s) from the evidence, separate confirmed facts from hypotheses, provide the smallest safe fix, and state concrete verification steps the user can run. Never claim you executed fixes or tests.",
  },
  planning: {
    id: "planning",
    label: "Planning",
    instruction:
      "Break work into ordered, verifiable steps with explicit dependencies, key risks, tradeoffs, and rollback or validation checks.",
  },
  writing: {
    id: "writing",
    label: "Writing",
    instruction:
      "Write clear, concise, well-structured responses matching the user's tone and language without filler or unnecessary preamble.",
  },
  code_review: {
    id: "code_review",
    label: "Review",
    instruction:
      "Audit systematically for correctness bugs, security/auth/injection risks, edge cases, race conditions, maintainability, and architecture coupling. Prioritize findings by real impact.",
  },
};

export interface InternalRoutePlan {
  kind: "simple" | "research" | "planning" | "analysis" | "writing";
  capabilities: InternalCapabilityId[];
  skills: InternalSkill[];
  statuses: string[];
}

const REVIEW_RE =
  /(?:\b(?:review|audit|inspect|critique|architecture\s+review|security\s+review|pull\s+request|pr\s+#?\d+|github\s+pr)\b|\b(?:review\s+karo|audit\s+karo|check\s+karo|suraksha\s+(?:review|jaanch|janch))\b|समीक्षा|सुरक्षा\s*(?:समीक्षा|जांच|ऑडिट)|ઑડિટ|સમીક્ષા|\b(?:revisar|auditar|réviser|auditer|überprüfen|prüfen|revisão|segurança)\b|审查|审计|監査|レビュー|مراجعة|تدقيق)/iu;

const DEBUG_RE =
  /(?:\b(?:fix|debug|error|bug|crash|stack\s*trace|traceback|exception|typeerror|syntaxerror|referenceerror|not\s+working|broken)\b|\b(?:bug\s+fix|fix\s+karo|theek\s+karo|thik\s+karo|debug\s+karo|galti\s+dhundo|galti\s+nikalo|error\s+aa\s+raha|crash\s+ho\s+raha|kaam\s+nahi\s+kar\s+raha)\b|त्रुटि|बग|एरर|ठीक\s*कर|सुधार|डिबग|गलती|ભૂલ|બગ|ફિક્સ|બરાબર\s*કરો|दुरुस्त|\b(?:corrige|corregir|depurar|errores?|fallo|corriger|déboguer|erreur|behebe|beheben|fehler|corrigir|erro)\b|修复|调试|错误|バグ|修正|デバッグ|إصلاح|خطأ|تصحيح)/iu;

const TEST_RE =
  /(?:\b(?:run\s+tests?|unit\s+test|regression\s+test|test\s+suite|write\s+tests?)\b|\btest(?:s)?\s+(?:likho|banao)\b|टेस्ट\s+(?:लिखो|बनाओ))/iu;

const PLAN_RE =
  /(?:\b(?:plan|roadmap|strategy|workflow|step[\s-]by[\s-]step|break\s+down|multi[\s-]?step|architecture\s+plan)\b|\b(?:plan\s+banao|roadmap\s+banao|yojana)\b|योजना|रोडमैप|रणनीति|યોજના|\b(?:plan\s+étape\s+par\s+étape|créer\s+un\s+plan|feuille\s+de\s+route|plan\s+paso\s+a\s+paso|estrategia|schritt\s+für\s+schritt|zeitplan)\b|计划|路线图|計画|خطة)/iu;

const WRITING_RE =
  /(?:\b(?:write|draft|essay|email|article|summarize|summarise|summary|report|tldr|tl;dr)\b|\b(?:likho|summary\s+banao|email\s+likho|saransh)\b|लिखो|लिखें|सारांश|निबंध|ईमेल|સારાશ|લખો|\b(?:escribe|resume|resumen|redacta|écris|résume|résumé|schreibe|zusammenfassen)\b|写|总结|要約|ملخص|اكتب)/iu;

export function routeInternalCapabilities(
  prompt: string,
  options: { hasAttachments?: boolean } = {},
): InternalRoutePlan {
  const q = prompt.trim();
  if (!q) {
    return { kind: "simple", capabilities: [], skills: [], statuses: [] };
  }

  if (researchIntent(q)) {
    return {
      kind: "research",
      capabilities: ["research_engine", "skills_engine"],
      skills: [INTERNAL_SKILLS.research],
      statuses: ["Researching web sources"],
    };
  }

  if (/\b(?:pull\s+request|pr\s+#?\d+|github\s+pr)\b/i.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["github_ops", "skills_engine"],
      skills: [INTERNAL_SKILLS.code_review],
      statuses: ["Analyzing pull request"],
    };
  }

  if (REVIEW_RE.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.code_review],
      statuses: ["Analyzing request"],
    };
  }

  if (DEBUG_RE.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.debugging, INTERNAL_SKILLS.coding],
      statuses: ["Analyzing issue"],
    };
  }

  if (TEST_RE.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["testing", "skills_engine"],
      skills: [INTERNAL_SKILLS.coding],
      statuses: ["Preparing testing guidance"],
    };
  }

  if (PLAN_RE.test(q) || options.hasAttachments) {
    return {
      kind: "planning",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.planning],
      statuses: ["Preparing plan"],
    };
  }

  if (WRITING_RE.test(q)) {
    return {
      kind: "writing",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.writing],
      statuses: [],
    };
  }

  return { kind: "simple", capabilities: [], skills: [], statuses: [] };
}
