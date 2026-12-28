/**
 * Orivelo AI — Lightweight Internal Capability & Skill Selector
 *
 * Activates only concise, task-relevant guidance inside Assistant and Agent
 * modes. Simple conversations stay fast with zero extra overhead.
 */

import { researchIntent } from "./router.ts";
import { isAutomationCreationPrompt } from "./automations.ts";

export type InternalCapabilityId =
  | "research_engine"
  | "skills_engine"
  | "automation_engine"
  | "scheduling"
  | "monitoring"
  | "github_ops"
  | "testing";

export type InternalSkillId =
  | "research"
  | "coding"
  | "debugging"
  | "planning"
  | "writing"
  | "code_review"
  | "automation";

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
      "Cite verified official sources only. Separate facts from assumptions. Never invent URLs.",
  },
  coding: {
    id: "coding",
    label: "Coding",
    instruction:
      "Provide clean, accurate, well-structured code explanations or examples as text only. Never claim code was executed.",
  },
  debugging: {
    id: "debugging",
    label: "Debugging",
    instruction:
      "Identify likely root causes, explain how to verify, and suggest clear minimal fixes.",
  },
  planning: {
    id: "planning",
    label: "Planning",
    instruction:
      "Break work into ordered, verifiable steps with clear dependencies and risks.",
  },
  writing: {
    id: "writing",
    label: "Writing",
    instruction:
      "Write clear, concise, structured responses without unnecessary preamble.",
  },
  code_review: {
    id: "code_review",
    label: "Review",
    instruction:
      "Check correctness, security, edge cases, clarity, and maintainability.",
  },
  automation: {
    id: "automation",
    label: "Automation",
    instruction:
      "Configure validated schedules, permissions, and honest runtime limits. Confirm ambiguous times or sensitive actions.",
  },
};

export interface InternalRoutePlan {
  kind: "simple" | "research" | "planning" | "analysis" | "writing" | "automation";
  capabilities: InternalCapabilityId[];
  skills: InternalSkill[];
  statuses: string[];
}

export function routeInternalCapabilities(
  prompt: string,
  options: { hasAttachments?: boolean } = {},
): InternalRoutePlan {
  const q = prompt.trim();
  if (!q) {
    return { kind: "simple", capabilities: [], skills: [], statuses: [] };
  }

  if (isAutomationCreationPrompt(q)) {
    const caps: InternalCapabilityId[] = ["automation_engine", "scheduling"];
    if (/\b(?:website|site|api|uptime|endpoint|monitor|health)\b/i.test(q)) {
      caps.push("monitoring");
    }
    if (/\b(?:github|pull\s+request|pr\b|repo(?:sitory)?)\b/i.test(q)) {
      caps.push("github_ops");
    }
    if (/\b(?:test|regression|suite)\b/i.test(q)) {
      caps.push("testing");
    }
    if (/\b(?:research|news|updates?|briefing)\b/i.test(q)) {
      caps.push("research_engine");
    }
    return {
      kind: "automation",
      capabilities: caps,
      skills: [INTERNAL_SKILLS.automation],
      statuses: ["Preparing automation"],
    };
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

  if (/\b(?:review|audit|inspect|critique)\b/i.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.code_review],
      statuses: ["Analyzing request"],
    };
  }

  if (/\b(?:fix|debug|error|bug|crash|stack\s*trace|traceback)\b/i.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.debugging, INTERNAL_SKILLS.coding],
      statuses: ["Analyzing issue"],
    };
  }

  if (/\b(?:run\s+tests?|unit\s+test|regression\s+test|test\s+suite)\b/i.test(q)) {
    return {
      kind: "analysis",
      capabilities: ["testing", "skills_engine"],
      skills: [INTERNAL_SKILLS.coding],
      statuses: ["Preparing testing guidance"],
    };
  }

  if (
    /\b(?:plan|roadmap|strategy|workflow|step[\s-]by[\s-]step|break\s+down|multi[\s-]?step)\b/i.test(
      q,
    ) ||
    options.hasAttachments
  ) {
    return {
      kind: "planning",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.planning],
      statuses: ["Preparing plan"],
    };
  }

  if (/\b(?:write|draft|essay|email|article|summarize|summarise|report)\b/i.test(q)) {
    return {
      kind: "writing",
      capabilities: ["skills_engine"],
      skills: [INTERNAL_SKILLS.writing],
      statuses: [],
    };
  }

  return { kind: "simple", capabilities: [], skills: [], statuses: [] };
}
