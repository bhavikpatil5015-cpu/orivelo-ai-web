/**
 * Orivelo AI — Autonomous Agent Loop (Plan → Execute → Observe → Verify → Replan)
 *
 * Uses the Universal Tool Engine and Qwen 3.8 27B native function-calling
 * (via `complete()` / injected planner) to actually execute authorized tools,
 * inspect results, verify outcomes, recover from failures, pause on approval
 * gates, and deliver evidence-grounded completions.
 */

import { createWorkingMemory, type TaskWorkingMemory } from "../lib/memory.ts";
import type {
  AgentPlanStep,
  AgentTaskEventPayload,
  ToolCallRequest,
  ToolDescriptor,
  ToolExecutionEvidence,
  ToolExecutionResult,
  ToolPendingApproval,
  ToolPermissionPolicy,
} from "../lib/tools.ts";
import { createToolApproval, recordToolAudit } from "./tool-governance-store.ts";
import type { UniversalToolEngine } from "./tool-engine.ts";

export interface PlannedActionBatch {
  rationale?: string;
  plan?: Array<{ id: string; title: string; toolName?: string; dependsOn?: string[] }>;
  calls: ToolCallRequest[];
  done?: boolean;
  clarificationQuestion?: string;
}

export interface AgentLoopOptions {
  taskId: string;
  userId: string;
  conversationId?: string;
  goal: string;
  engine: UniversalToolEngine;
  permissions?: Record<string, ToolPermissionPolicy>;
  approvedCallKeys?: ReadonlySet<string>;
  maxRounds?: number;
  signal: AbortSignal;
  onEvent?: (event: AgentTaskEventPayload) => void;
  /**
   * Decides the next plan/batch of tool calls from the available tool catalog
   * and verified working memory. Kept injectable for deterministic integration tests.
   */
  planner: (input: {
    goal: string;
    round: number;
    availableTools: ToolDescriptor[];
    workingMemory: TaskWorkingMemory;
    previousResults: ToolExecutionResult[];
    replanReason?: string;
    signal: AbortSignal;
  }) => Promise<PlannedActionBatch>;
  /**
   * Optional custom verifier checking whether intermediate/final results satisfy the goal.
   */
  verifier?: (input: {
    goal: string;
    results: ToolExecutionResult[];
    workingMemory: TaskWorkingMemory;
  }) => { ok: boolean; issues: string[]; recoverable: boolean };
}

export interface AgentLoopOutcome {
  status: "completed" | "awaiting_approval" | "clarification_needed" | "blocked" | "failed" | "cancelled";
  plan: AgentPlanStep[];
  results: ToolExecutionResult[];
  evidence: ToolExecutionEvidence[];
  pendingApprovals: ToolPendingApproval[];
  workingMemory: TaskWorkingMemory;
  clarificationQuestion?: string;
  blockers: string[];
  rounds: number;
  replans: number;
  /** True only if at least one tool returned verified ok evidence. */
  hasVerifiedToolEvidence: boolean;
  /** Formats verified evidence safely for final answer synthesis. */
  evidenceDigest: string;
}

function defaultVerify(
  results: ToolExecutionResult[],
): { ok: boolean; issues: string[]; recoverable: boolean } {
  if (results.length === 0) return { ok: true, issues: [], recoverable: false };
  const issues: string[] = [];
  let recoverable = false;
  for (const r of results) {
    if (r.status === "ok") continue;
    if (r.status === "approval_required" || r.status === "denied") {
      issues.push(`${r.toolName}: ${r.status} (${r.error ?? "requires authorization"})`);
    } else if (r.status === "timeout" || r.retryable) {
      issues.push(`${r.toolName}: recoverable failure (${r.error ?? r.status})`);
      recoverable = true;
    } else {
      issues.push(`${r.toolName}: ${r.error ?? r.status}`);
    }
  }
  return { ok: issues.length === 0, issues, recoverable };
}

export async function runAutonomousAgentLoop(
  opts: AgentLoopOptions,
): Promise<AgentLoopOutcome> {
  const maxRounds = Math.max(1, Math.min(4, opts.maxRounds ?? 3));
  const workingMemory = createWorkingMemory(opts.taskId, opts.goal);
  const allResults: ToolExecutionResult[] = [];
  const allEvidence: ToolExecutionEvidence[] = [];
  const pendingApprovals: ToolPendingApproval[] = [];
  let currentPlan: AgentPlanStep[] = [];
  let blockers: string[] = [];
  let replanReason: string | undefined;
  let replans = 0;
  let rounds = 0;

  const emit = (payload: AgentTaskEventPayload) => {
    opts.onEvent?.({ ...payload, executedCode: false, evidenceCount: allEvidence.length });
  };

  emit({ lifecycle: "understanding", stage: "Understanding request and available capabilities" });

  for (let round = 0; round < maxRounds; round++) {
    if (opts.signal.aborted) {
      emit({ lifecycle: "cancelled", stage: "Task cancelled" });
      return {
        status: "cancelled",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        workingMemory,
        blockers: ["Cancelled by user."],
        rounds,
        replans,
        hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    rounds += 1;
    emit({
      lifecycle: round === 0 ? "planning" : "replanning",
      stage: round === 0 ? "Preparing execution plan" : "Replanning after observation",
      replanReason,
    });

    const availableTools = opts.engine.list({ onlyAvailable: true });
    emit({
      lifecycle: "selecting_tools",
      stage: `Selecting from ${availableTools.length} available tool(s)`,
    });

    const decision = await opts.planner({
      goal: opts.goal,
      round,
      availableTools,
      workingMemory,
      previousResults: allResults,
      replanReason,
      signal: opts.signal,
    });

    if (decision.clarificationQuestion) {
      emit({
        lifecycle: "blocked",
        stage: "Clarification needed before executing",
      });
      return {
        status: "clarification_needed",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        workingMemory,
        clarificationQuestion: decision.clarificationQuestion,
        blockers: [decision.clarificationQuestion],
        rounds,
        replans,
        hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    if (decision.plan?.length) {
      currentPlan = decision.plan.map((p) => ({
        id: p.id,
        title: p.title,
        toolName: p.toolName,
        dependsOn: p.dependsOn,
        status: "pending",
      }));
    }

    if (decision.done || decision.calls.length === 0) {
      break;
    }

    emit({
      lifecycle: "executing",
      stage: `Executing ${decision.calls.length} authorized action(s)`,
      plan: currentPlan,
    });

    const dagOutcome = await opts.engine.executeDag(decision.calls, {
      userId: opts.userId,
      taskId: opts.taskId,
      conversationId: opts.conversationId,
      signal: opts.signal,
      permissions: opts.permissions,
      approvedCallKeys: opts.approvedCallKeys,
      onApprovalRequired: async (approval, rawArgs) => {
        await createToolApproval(opts.userId, opts.taskId, approval, rawArgs);
      },
      onAudit: async (evidence) => {
        allEvidence.push(evidence);
        await recordToolAudit(opts.userId, opts.taskId, evidence);
      },
      onProgress: (ev) => {
        const toolDef = opts.engine.get(ev.toolName)?.descriptor;
        emit({
          lifecycle: ev.status === "approval_required" ? "awaiting_approval" : "executing",
          stage:
            ev.status === "started"
              ? `Running ${toolDef?.title ?? ev.toolName}`
              : `${toolDef?.title ?? ev.toolName}: ${ev.status}`,
          toolCall: {
            callId: ev.callId,
            toolName: ev.toolName,
            source: toolDef?.source ?? "builtin",
            status: ev.status,
            durationMs: ev.durationMs,
            summary: ev.summary,
          },
        });
      },
    });

    if (dagOutcome.hasCycle) {
      blockers = ["Execution plan contained a circular task dependency and was rejected."];
      emit({ lifecycle: "failed", stage: blockers[0] });
      return {
        status: "failed",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        workingMemory,
        blockers,
        rounds,
        replans,
        hasVerifiedToolEvidence: false,
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    const roundResults = [...dagOutcome.results.values()];
    allResults.push(...roundResults);

    for (const r of roundResults) {
      workingMemory.observations.push({
        step: r.toolName,
        summary: r.evidence.summary,
        verified: r.status === "ok" && r.evidence.verified,
        at: Date.now(),
      });
      if (r.status === "ok") {
        workingMemory.completedStepIds.push(r.callId);
      } else if (r.error) {
        workingMemory.blockers.push(`${r.toolName}: ${r.error}`);
      }
      const planStep = currentPlan.find((p) => p.id === r.callId || p.toolName === r.toolName);
      if (planStep) {
        planStep.status =
          r.status === "ok"
            ? "completed"
            : r.status === "approval_required"
              ? "awaiting_approval"
              : r.status === "denied"
                ? "blocked"
                : "failed";
        planStep.verificationNote = r.evidence.summary;
        planStep.durationMs = r.durationMs;
      }
    }
    workingMemory.updatedAt = Date.now();

    if (dagOutcome.pendingApprovals.length > 0) {
      pendingApprovals.push(...dagOutcome.pendingApprovals);
      emit({
        lifecycle: "awaiting_approval",
        stage: `Waiting for approval (${dagOutcome.pendingApprovals[0]!.toolName})`,
        plan: currentPlan,
        pendingApproval: dagOutcome.pendingApprovals[0],
      });
      return {
        status: "awaiting_approval",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        workingMemory,
        blockers: [`Approval required for ${dagOutcome.pendingApprovals.map((a) => a.toolName).join(", ")}.`],
        rounds,
        replans,
        hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    // Verify step outputs independently
    emit({ lifecycle: "verifying", stage: "Verifying tool results", plan: currentPlan });
    const verification = (opts.verifier ?? (({ results }) => defaultVerify(results)))({
      goal: opts.goal,
      results: roundResults,
      workingMemory,
    });

    if (verification.ok) {
      emit({ lifecycle: "completed", stage: "Verification passed", plan: currentPlan });
      return {
        status: "completed",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        workingMemory,
        blockers: [],
        rounds,
        replans,
        hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    blockers = verification.issues;
    if (verification.recoverable && round + 1 < maxRounds) {
      replans += 1;
      replanReason = verification.issues.join("; ").slice(0, 300);
      continue;
    }

    break;
  }

  const hasOk = allEvidence.some((e) => e.status === "ok" && e.verified);
  const finalStatus = hasOk && blockers.length === 0 ? "completed" : blockers.length > 0 ? "blocked" : "completed";
  emit({
    lifecycle: finalStatus,
    stage: finalStatus === "completed" ? "Completed with verified evidence" : "Completed with blockers",
    plan: currentPlan,
  });

  return {
    status: finalStatus,
    plan: currentPlan,
    results: allResults,
    evidence: allEvidence,
    pendingApprovals,
    workingMemory,
    blockers,
    rounds,
    replans,
    hasVerifiedToolEvidence: hasOk,
    evidenceDigest: formatEvidenceDigest(allResults),
  };
}

export function formatEvidenceDigest(results: ToolExecutionResult[]): string {
  if (!results.length) return "";
  const sections: string[] = [];
  for (const r of results) {
    if (r.status === "ok") {
      sections.push(
        `### Tool: ${r.toolName} (verified=${r.evidence.verified}, executedCode=${r.evidence.executesCode}, ${r.durationMs}ms)\n${r.fencedText ?? r.evidence.summary}`,
      );
    } else {
      sections.push(
        `### Tool: ${r.toolName} (status=${r.status})\n${r.error ?? r.evidence.summary}`,
      );
    }
  }
  return sections.join("\n\n");
}

/**
 * Decides whether a request should enter the autonomous tool-calling Agent loop
 * or stay on the fast direct response path (minimizing model calls & free neuron usage).
 * Works for BOTH built-in tools AND user-connected MCP/plugin tools.
 */
export function shouldUseAgentToolLoop(params: {
  kind: "assistant" | "agent";
  prompt: string;
  structured: boolean;
  hasExternalTools: boolean;
  hasFiles: boolean;
  useAutonomousBrowserFlow?: boolean;
}): boolean {
  if (params.kind !== "agent" || params.structured) return false;
  if (params.useAutonomousBrowserFlow) return false;
  if (params.hasExternalTools) return true;
  const p = params.prompt.trim();
  if (!p) return false;
  // Built-in tool intent triggers (zero false positives on greetings or simple Q&A)
  const wantsStaticCode =
    /```[\s\S]+```/.test(p) &&
    /\b(?:analyz|audit|review|scan|security|vuln|bug|cycle|inspect|check)\w*\b/i.test(p);
  const wantsDocumentGen =
    /\b(?:generate|create|export|save|build|produce)\b[^.\n]{0,40}\b(?:downloadable|csv|json|markdown|report|artifact|spreadsheet)\b/i.test(
      p,
    );
  const wantsCompare =
    params.hasFiles && /\b(?:compare|diff|difference|overlap|versus|vs)\b/i.test(p);
  const wantsMemory =
    /\b(?:remember (?:this|that)|save (?:this )?(?:to )?memory|recall|what do you remember)\b/i.test(
      p,
    );
  return wantsStaticCode || wantsDocumentGen || wantsCompare || wantsMemory;
}
