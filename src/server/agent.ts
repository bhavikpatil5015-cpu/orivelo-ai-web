import { researchPlan, research } from "./research.ts";
import type { Activity } from "./browser.ts";
import { understand, preparePlan } from "../lib/planning.ts";
import { routeInternalCapabilities } from "../lib/internal-router.ts";
import { classifyPrompt, type PromptClassification } from "../lib/route-engine.ts";
import {
  buildOriveloSystemPrompt,
  type VerifiedToolStatus,
} from "../lib/system-context.ts";
import { Problem } from "./security.ts";
import { z } from "zod";
import type { Turn } from "./intelligence.ts";

export const job = z.object({
  request: z.uuid(),
  kind: z.enum(["assistant", "agent"]),
  prompt: z.string().trim().min(1).max(12000),
  conversation: z.string().min(1).max(128),
  promptId: z.string().min(1).max(128),
  files: z.array(z.uuid()).max(3).default([]),
  automatic: z.boolean().optional(),
  structured: z.boolean().default(false),
  model: z.string().trim().min(3).max(120).optional(),
  clientContext: z
    .object({
      timezone: z.string().max(80).optional(),
    })
    .optional(),
});
export type Job = z.infer<typeof job>;

export function orchestrate(
  input: Job,
  history: Turn[],
  options?: {
    classification?: PromptClassification;
    toolStatus?: VerifiedToolStatus;
  },
) {
  const decision = understand(
    input.prompt,
    history.findLast((t) => t.role === "user")?.content,
    input.files.length > 0,
  );
  const classification =
    options?.classification ??
    classifyPrompt({
      prompt: input.prompt,
      hasFiles: input.files.length > 0,
      conversationTurns: history.length,
      structuredOutput: input.structured,
    });
  const web = researchPlan(input);
  if (input.automatic) {
    input.kind = classification.pipeline;
  }
  const structuredPlanning =
    input.kind === "agent" &&
    (decision.route.intent === "agent" || classification.pipeline === "agent");
  const internalPlan = routeInternalCapabilities(input.prompt, {
    hasAttachments: input.files.length > 0,
  });
  return {
    web,
    classification,
    internalPlan,
    async run(
      scope: string,
      docs: string[],
      preferences: string,
      signal: AbortSignal,
      send: Activity,
      boundedFreeTurn: boolean,
      step: Parameters<typeof execute>[5],
      searchQuota?: {
        check: () => Promise<void>;
        record: () => Promise<void>;
      },
    ) {
      if (web) {
        return research(
          web,
          scope,
          input.structured,
          signal,
          send,
          undefined,
          searchQuota,
        );
      }
      if (structuredPlanning) {
        send({ stage: "Understanding requirements and preparing plan" });
      } else if (internalPlan.statuses.length > 0) {
        send({ stage: internalPlan.statuses[0] });
      }
      const proposal = structuredPlanning ? preparePlan(decision.request) : undefined;
      await execute(
        input,
        history,
        docs,
        preferences,
        signal,
        step,
        boundedFreeTurn,
        proposal,
        internalPlan,
        options?.toolStatus,
      );
    },
  };
}

export function stages(input: Job): readonly (readonly [string, string])[] {
  if (input.kind === "assistant") {
    return [["Assistant", "Answer the request clearly and concisely."]];
  }
  return [
    ["Analysis", "Identify requirements, assumptions, and constraints."],
    ["Planning", "Break the request into ordered subtasks with clear criteria."],
    [
      "Processing",
      "Work through each planned subtask sequentially using reasoning and text only.",
    ],
    [
      "Verification",
      "Review the draft against all criteria and flag any gaps or uncertainties.",
    ],
    [
      "Result",
      "Deliver a clear final Markdown report with Summary, Plan/Deliverables, Verification, and Limitations.",
    ],
  ];
}

export async function execute(
  input: Job,
  history: Turn[],
  documents: string[],
  preferences: string,
  signal: AbortSignal,
  run: (
    label: string,
    messages: Turn[],
    last: boolean,
    index: number,
    proposal?: ReturnType<typeof preparePlan>,
  ) => Promise<string>,
  boundedFreeTurn = false,
  proposal?: ReturnType<typeof preparePlan>,
  internalPlan?: ReturnType<typeof routeInternalCapabilities>,
  toolStatus?: VerifiedToolStatus,
) {
  // Keep Agent mode fast and within free-tier Workers AI quotas by completing
  // sequential plan + task processing + verification in one bounded turn.
  const plan =
    (boundedFreeTurn || input.automatic) && input.kind === "agent"
      ? ([
          [
            "Plan and response",
            "Analyze the goal, outline sequential steps, process the task thoroughly, verify completeness, and present the final report directly in chat. Text only — never claim external code execution.",
          ],
        ] as const)
      : stages(input);
  const skillContext = internalPlan?.skills.length
    ? " " +
      internalPlan.skills
        .map((s) => `${s.label}: ${s.instruction}`)
        .join(" ")
    : "";
  let result = "";
  const shared: string[] = [];
  for (const [i, [label, task]] of plan.entries()) {
    signal.throwIfAborted();
    const last = i === plan.length - 1;
    const system = buildOriveloSystemPrompt({
      mode: input.kind,
      prompt: input.prompt,
      timezone: input.clientContext?.timezone,
      tools: toolStatus ?? {
        tavilyConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
        browserEnabled: process.env.ORIVELO_BROWSER_FREE === "1",
        supabaseConfigured: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()),
      },
      skillContext,
      structured: input.structured && last,
    });
    const messages: Turn[] = [
      { role: "system", content: system },
      ...history,
      {
        role: "user",
        content: JSON.stringify({
          request: input.prompt,
          preferences,
          documents,
          proposal,
          previous: shared,
          role: label,
          task,
        }),
      },
    ];
    for (let attempt = 0; ; attempt++) {
      try {
        result = await run(label, messages, last, i, proposal);
        break;
      } catch (err) {
        if (
          attempt === 0 &&
          !signal.aborted &&
          err instanceof Problem &&
          (err.status === 502 || err.status === 503 || err.status === 504)
        ) {
          continue;
        }
        throw err;
      }
    }
    signal.throwIfAborted();
    shared.push(label + ": " + result.slice(0, 2200));
  }
  return result;
}
