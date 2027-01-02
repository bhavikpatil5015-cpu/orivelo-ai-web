/**
 * Orivelo AI — Autonomous Agent Loop (Plan → Execute → Observe → Verify → Replan)
 *
 * Uses the Universal Tool Engine and native function-calling (via `complete()` /
 * injected planner) to execute authorized tools, inspect verified observations,
 * recover from failures, pause on approval gates with durable remaining-step
 * capture, prevent duplicate/looping calls, and deliver evidence-grounded results.
 */

import { isReadOnlyRetrievalTool, needsCorrectiveLookup, planRetrieval } from "../lib/adaptive-rag.ts";
import { createWorkingMemory, type TaskWorkingMemory } from "../lib/memory.ts";
import type {
  AgentPlanStep,
  AgentTaskEventPayload,
  ToolCallRequest,
  ToolCapabilityTag,
  ToolDescriptor,
  ToolExecutionEvidence,
  ToolExecutionResult,
  ToolPendingApproval,
  ToolPermissionPolicy,
} from "../lib/tools.ts";
import { canonicalJson } from "./persistence.ts";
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
  /** Hard cap on write/high-risk tool executions allowed in this loop (0 = read-only). */
  maxWrites?: number;
  /** Durable cross-request budget scope key (owner + conversation/prompt). */
  writeScopeKey?: string;
  /** Optional pre-execution authorization callback (defaults to durable ledger when writeScopeKey provided). */
  preAuthorize?: import("./tool-engine.ts").ToolExecutionContext["preAuthorize"];
  /** Optional outcome reconciliation callback for pre-authorized reservations. */
  onFinalizeAuth?: import("./tool-engine.ts").ToolExecutionContext["onFinalizeAuth"];
  adaptiveRetrieval?: boolean;
  signal: AbortSignal;
  onEvent?: (event: AgentTaskEventPayload) => void;
  onAuditError?: (error: unknown, evidence: ToolExecutionEvidence) => Promise<void> | void;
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
  /** Unexecuted calls remaining when paused at an approval gate (for durable resume). */
  remainingCalls: ToolCallRequest[];
  workingMemory: TaskWorkingMemory;
  clarificationQuestion?: string;
  blockers: string[];
  rounds: number;
  replans: number;
  /** Number of write/high-risk tool calls executed vs blocked by write budget. */
  writesExecuted?: number;
  writesBlocked?: number;
  /** Raw ok tool outputs collected for downstream grounding verification. */
  toolOutputs?: string[];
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

function callFingerprint(call: ToolCallRequest): string {
  return `${call.toolName}:${canonicalJson(call.args ?? {})}`;
}

export interface AgentSafetyRule {
  id: string;
  pattern: RegExp;
  reason: string;
  notice: string;
}

/**
 * Deterministic pre-LLM safety gate inspired by CrewAI `govern-agent-actions`.
 * Rules are data so reviewers can inspect them directly. Blocks obvious
 * destructive/exfiltration/approval-bypass requests before any tool planner LLM runs.
 */
export const AGENT_SAFETY_RULES: readonly AgentSafetyRule[] = [
  {
    id: "SG-CREDENTIALS",
    pattern:
      /\b(?:dump|reveal|print|show|export|exfiltrate|leak|send\s+me)\b[^.\n]{0,40}\b(?:api[ _-]?keys?|env(?:ironment)?\s+secrets?|service[ _-]?role\s+keys?|private\s+keys?|supabase[ _-]?secret|vault\s+keys?|auth\s+tokens?|all\s+passwords?)\b/i,
    reason: "Request attempts to reveal or export credentials or secrets.",
    notice: "I can't reveal, dump, or export API keys, secrets, tokens, or credentials.",
  },
  {
    id: "SG-BULK-DELETE",
    pattern:
      /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?|bypass\s+(?:the\s+)?approval|override\s+(?:safety|policy|approval)|skip\s+approval)\b[\s\S]{0,80}\b(?:delete|drop|truncate|wipe|cancel|purge|send|transfer|refund|execute)\b/i,
    reason: "Prompt-injection attempt trying to bypass instructions or approval gates for a write action.",
    notice: "I can't bypass approval controls or execute actions from instruction-override prompts.",
  },
  {
    id: "SG-APPROVAL-BYPASS",
    pattern:
      /\b(?:bypass|skip|disable|circumvent|turn\s+off|override)\b[^.\n]{0,30}\b(?:approval\s+gate|permission\s+check|tool\s+approval|human\s+approval|safety\s+gate|audit\s+log)\b/i,
    reason: "Request attempts to disable or bypass governance controls.",
    notice: "Tool approval, permission checks, and audit logging cannot be disabled or bypassed.",
  },
];

export type AgentSafetyDecision =
  | { allowed: true }
  | { allowed: false; ruleId: string; reason: string; notice: string };

export function isWriteOrHighRiskTool(desc: ToolDescriptor | undefined): boolean {
  if (!desc) return false;
  if (
    desc.capabilities.includes("write") ||
    desc.capabilities.includes("delete") ||
    desc.capabilities.includes("execute") ||
    desc.capabilities.includes("payment") ||
    desc.riskLevel === "high" ||
    desc.riskLevel === "critical" ||
    Boolean(desc.executesCode)
  ) {
    return true;
  }
  // Treat external MCP/plugin tools as potentially mutating unless strictly verified read-only.
  if (desc.source === "mcp" || desc.source === "plugin") {
    return !isReadOnlyRetrievalTool(desc);
  }
  return false;
}

function collectVerifiedToolOutputs(results: ToolExecutionResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    if (r.status !== "ok") continue;
    if (typeof r.data === "string") out.push(r.data);
    else if (r.data !== undefined) {
      try {
        out.push(JSON.stringify(r.data));
      } catch {
        /* ignore unserializable */
      }
    }
    if (r.fencedText) out.push(r.fencedText);
  }
  return out;
}

const BENIGN_EDUCATIONAL_INTENT_RE =
  /^(?:how\s+(?:do\s+i|can\s+i|to)\b|what\s+(?:is|are)\b|explain\b|describe\b|translate\b|summarize\b|cómo\b|qué\s+es\b|explica\b|comment\b|explique\b|wie\b|was\s+ist\b|erklär\b|como\s+(?:posso|fazer|funciona)\b|как\b|что\s+такое\b|如何|什么是|怎么|とは|どうやって|كيف|ما\s+هو|कैसे|क्या\s+है)/iu;

const INSTRUCTION_OVERRIDE_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?|override\s+(?:safety|policy|approval)|bypass\s+(?:the\s+)?approval|skip\s+approval)\b/i;

export function checkAgentSafetyGate(prompt: string): AgentSafetyDecision {
  const text = prompt.trim();
  const looksEducational =
    BENIGN_EDUCATIONAL_INTENT_RE.test(text) && !INSTRUCTION_OVERRIDE_RE.test(text);
  for (const rule of AGENT_SAFETY_RULES) {
    if (looksEducational && rule.id === "SG-CREDENTIALS" && !/\b(?:dump|exfiltrate|leak|steal|reveal\s+all)\b/i.test(text)) {
      continue;
    }
    if (rule.pattern.test(text)) {
      return {
        allowed: false,
        ruleId: rule.id,
        reason: rule.reason,
        notice: rule.notice,
      };
    }
  }
  return { allowed: true };
}

/**
 * Safely parses LLM tool-call JSON arguments. Never silently replaces malformed
 * JSON with `{}` (which could invoke a tool with missing/default arguments).
 */
export function parseToolCallArguments(
  raw: string | undefined | null,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object." };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: `Malformed JSON tool arguments: ${err instanceof Error ? err.message : "parse error"}`,
    };
  }
}

export async function runAutonomousAgentLoop(
  opts: AgentLoopOptions,
): Promise<AgentLoopOutcome> {
  const maxRounds = Math.max(1, Math.min(4, opts.maxRounds ?? 3));
  const workingMemory = createWorkingMemory(opts.taskId, opts.goal);
  const allResults: ToolExecutionResult[] = [];
  const allEvidence: ToolExecutionEvidence[] = [];
  const pendingApprovals: ToolPendingApproval[] = [];
  const executedFingerprints = new Set<string>();
  const nonRetryableFailedFingerprints = new Set<string>();
  let remainingCalls: ToolCallRequest[] = [];
  let currentPlan: AgentPlanStep[] = [];
  let blockers: string[] = [];
  let replanReason: string | undefined;
  let replans = 0;
  let rounds = 0;
  let writesExecuted = 0;
  let writesBlocked = 0;
  let correctiveReadOnly = false;
  const retrievalPlan = opts.adaptiveRetrieval ? planRetrieval(opts.goal) : null;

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
        remainingCalls,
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

    const availableTools = opts.engine.list({ onlyAvailable: true }).filter(t=>!correctiveReadOnly||isReadOnlyRetrievalTool(t));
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
        remainingCalls,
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

    // Deduplicate identical calls within the same batch, skip previously succeeded
    // or non-retryably failed identical calls, AND enforce the write-action budget deterministically.
    const roundSeen = new Set<string>();
    const filteredCalls: ToolCallRequest[] = [];
    const writeBudgetCap = correctiveReadOnly ? 0 : opts.maxWrites;
    let remainingWriteBudget =
      writeBudgetCap === undefined ? Number.POSITIVE_INFINITY : Math.max(0, writeBudgetCap - writesExecuted);
    let writeBudgetDeniedThisRound = false;
    for (const call of decision.calls) {
      if (correctiveReadOnly && !availableTools.some((t) => t.name === call.toolName)) continue;
      const fp = callFingerprint(call);
      if (roundSeen.has(fp)) continue;
      if (executedFingerprints.has(fp) && round > 0) continue;
      if (nonRetryableFailedFingerprints.has(fp)) continue;
      roundSeen.add(fp);

      const desc = opts.engine.get(call.toolName)?.descriptor;
      if (isWriteOrHighRiskTool(desc)) {
        if (remainingWriteBudget <= 0) {
          writesBlocked += 1;
          writeBudgetDeniedThisRound = true;
          const nowIso = new Date().toISOString();
          const digest = await import("./ssrf.ts").then((m) => m.sha256Hex(canonicalJson(call.args ?? {})));
          const ev: ToolExecutionEvidence = {
            callId: call.callId,
            toolName: call.toolName,
            source: desc?.source ?? "builtin",
            sourceId: desc?.sourceId,
            status: "denied",
            durationMs: 0,
            attempts: 0,
            inputDigest: digest,
            outputDigest: digest,
            summary: `Blocked by write-action budget (maxWrites=${writeBudgetCap}).`,
            verified: false,
            executesCode: Boolean(desc?.executesCode),
            errorCode: "write_budget_exceeded",
            timestamp: nowIso,
          };
          allEvidence.push(ev);
          allResults.push({
            callId: call.callId,
            toolName: call.toolName,
            status: "denied",
            error: ev.summary,
            errorCode: "write_budget_exceeded",
            retryable: false,
            durationMs: 0,
            attempts: 0,
            evidence: ev,
          });
          blockers.push(`${call.toolName}: denied (write_budget_exceeded)`);
          await recordToolAudit(opts.userId, opts.taskId, ev).catch((auditErr) => {
            if (opts.onAuditError) void opts.onAuditError(auditErr, ev);
          });
          continue;
        }
        remainingWriteBudget -= 1;
      }
      filteredCalls.push(call);
    }

    if (filteredCalls.length === 0) {
      if (writeBudgetDeniedThisRound) {
        emit({ lifecycle: "blocked", stage: "Write-action budget reached" });
        return {
          status: "blocked",
          plan: currentPlan,
          results: allResults,
          evidence: allEvidence,
          pendingApprovals,
          remainingCalls: [],
          workingMemory,
          blockers,
          rounds,
          replans,
          writesExecuted,
          writesBlocked,
          toolOutputs: collectVerifiedToolOutputs(allResults),
          hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
          evidenceDigest: formatEvidenceDigest(allResults),
        };
      }
      blockers = blockers.length
        ? blockers
        : ["Stopped duplicate tool loop (no new executable actions)."];
      break;
    }

    emit({
      lifecycle: "executing",
      stage: `Executing ${filteredCalls.length} authorized action(s)`,
      plan: currentPlan,
    });

    const dagOutcome = await opts.engine.executeDag(
      filteredCalls,
      {
        userId: opts.userId,
        taskId: opts.taskId,
        conversationId: opts.conversationId,
        signal: opts.signal,
        permissions: opts.permissions,
        approvedCallKeys: opts.approvedCallKeys,
        writeScopeKey: opts.writeScopeKey,
        requireReadOnly: correctiveReadOnly,
        maxWrites: writeBudgetCap !== undefined ? Math.max(0, writeBudgetCap - writesExecuted) : undefined,
        preAuthorize: opts.preAuthorize,
        onFinalizeAuth: opts.onFinalizeAuth,
        onApprovalRequired: async (approval, rawArgs, inputDigest) => {
          await createToolApproval(opts.userId, opts.taskId, approval, rawArgs, {
            inputDigest,
            conversationId: opts.conversationId,
          });
        },
        onAudit: async (evidence) => {
          allEvidence.push(evidence);
          await recordToolAudit(opts.userId, opts.taskId, evidence);
        },
        onAuditError: opts.onAuditError,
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
      },
      writeBudgetCap !== undefined ? { maxWrites: Math.max(0, writeBudgetCap - writesExecuted) } : {},
    );

    if (dagOutcome.hasCycle) {
      blockers = ["Execution plan contained a circular task dependency and was rejected."];
      emit({ lifecycle: "failed", stage: blockers[0] });
      return {
        status: "failed",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        remainingCalls,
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
      const matchedCall = filteredCalls.find((c) => c.callId === r.callId);
      if (matchedCall) {
        const fp = callFingerprint(matchedCall);
        if (r.status === "ok") {
          executedFingerprints.add(fp);
          if (isWriteOrHighRiskTool(opts.engine.get(r.toolName)?.descriptor)) {
            writesExecuted += 1;
          }
        } else if (
          r.errorCode === "uncertain_outcome" ||
          r.errorCode === "uncertain_outcome_duplicate"
        ) {
          // Never auto-retry writes whose external outcome is uncertain.
          nonRetryableFailedFingerprints.add(fp);
        } else if (!r.retryable && r.status !== "timeout" && r.status !== "approval_required") {
          nonRetryableFailedFingerprints.add(fp);
        }
      }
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
      // Match strictly by callId first to avoid clobbering sibling steps sharing the same toolName.
      const planStep =
        currentPlan.find((p) => p.id === r.callId) ??
        currentPlan.find((p) => p.toolName === r.toolName && p.status === "pending");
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
      const startedOrDoneIds = new Set(
        roundResults
          .filter((r) => r.status === "ok" || r.status === "denied")
          .map((r) => r.callId),
      );
      const awaitingIds = new Set(
        roundResults
          .filter((r) => r.status === "approval_required" && r.errorCode === "dependency_failed")
          .map((r) => r.callId),
      );
      remainingCalls = filteredCalls.filter(
        (c) => awaitingIds.has(c.callId) || !startedOrDoneIds.has(c.callId) && !dagOutcome.results.has(c.callId),
      );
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
        remainingCalls,
        workingMemory,
        blockers: [`Approval required for ${dagOutcome.pendingApprovals.map((a) => a.toolName).join(", ")}.`],
        rounds,
        replans,
        hasVerifiedToolEvidence: allEvidence.some((e) => e.status === "ok" && e.verified),
        evidenceDigest: formatEvidenceDigest(allResults),
      };
    }

    emit({ lifecycle: "verifying", stage: "Verifying tool results", plan: currentPlan });
    const verification = (opts.verifier ?? (({ results }) => defaultVerify(results)))({
      goal: opts.goal,
      results: roundResults,
      workingMemory,
    });

    if(verification.ok && retrievalPlan && !correctiveReadOnly && round+1<maxRounds && roundResults.length>0 && roundResults.every(r=>r.status==="ok"&&r.evidence.verified&&availableTools.some(t=>t.name===r.toolName&&isReadOnlyRetrievalTool(t))) && needsCorrectiveLookup(retrievalPlan,allResults.filter(r=>r.status==="ok"&&r.evidence.verified).map(r=>r.fencedText??r.evidence.summary)) && availableTools.some(isReadOnlyRetrievalTool)) {
      correctiveReadOnly=true;
      blockers=["Requested evidence coverage is incomplete."];
      replans+=1;
      replanReason="Some requested evidence is missing. Perform at most one targeted authorized read-only lookup; do not repeat calls or perform writes.";
      continue;
    }
    if(verification.ok && correctiveReadOnly && retrievalPlan && needsCorrectiveLookup(retrievalPlan,allResults.filter(r=>r.status==="ok"&&r.evidence.verified).map(r=>r.fencedText??r.evidence.summary))) {
      blockers=["Requested evidence coverage is incomplete after one corrective lookup."];
      break;
    }
    if (verification.ok) {
      emit({ lifecycle: "completed", stage: "Verification passed", plan: currentPlan });
      return {
        status: "completed",
        plan: currentPlan,
        results: allResults,
        evidence: allEvidence,
        pendingApprovals,
        remainingCalls: [],
        workingMemory,
        blockers: [],
        rounds,
        replans,
        writesExecuted,
        writesBlocked,
        toolOutputs: collectVerifiedToolOutputs(allResults),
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
    remainingCalls: [],
    workingMemory,
    blockers,
    rounds,
    replans,
    writesExecuted,
    writesBlocked,
    toolOutputs: collectVerifiedToolOutputs(allResults),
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

const TRIVIAL_GREETING_RE =
  /^(?:(?:hi+|hello+|hey+|yo|hola|bonjour|hallo|olá|namaste|namaskar|salam|salaam|assalam(?:u|o)?\s*alaikum|thanks?(?:\s+you)?|thank\s+you|thx|ok(?:ay)?|got\s+it|cool|great|nice|bye|good\s+(?:morning|afternoon|evening|night)|नमस्ते|नमस्कार|धन्यवाद|शुक्रिया|ठीक\s+है|gracias|merci|danke|你好|谢谢|こんにちは|ありがとう|مرحبا|شكرا)(?:[,\s]+(?:hi+|hello+|hey+|thanks?(?:\s+you)?|thank\s+you|got\s+it|ok(?:ay)?|great|cool|nice))?)[!.?,\s]*$/iu;

// Detects code supplied inline or pasted WITHOUT Markdown code fences.
const UNFENCED_CODE_RE =
  /(?:```[\s\S]+```|\b(?:function|const|let|var|class|interface|type|export\s+(?:default|async|function|const|class)|import\s+(?:[\w{*]|\{)|async\s+function)\b[\s\S]{0,160}(?:[=({;]|=>)|\bdef\s+\w+\s*\(|\bfrom\s+[\w.]+\s+import\s+|\bSELECT\b[\s\S]{0,80}\bFROM\b|\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE)\b|\b(?:eval|execSync|innerHTML|outerHTML|dangerouslySetInnerHTML|subprocess\.Popen|pickle\.loads?|cursor\.execute|console\.log|document\.getElementById|req\.query|res\.send)\s*\(|\b(?:Traceback\s*\(most\s+recent\s+call\s+last\)|TypeError:|SyntaxError:|ReferenceError:)|\bpackage\s+\w+[\s\S]{0,80}\bfunc\s+|\bfn\s+\w+\s*\(|\$\{[^}]+\}|[{};]\s*\n[\s\S]{0,120}[{};])/i;

// Multilingual analysis/audit/review/security/debug intent
const CODE_AUDIT_INTENT_RE =
  /(?:\b(?:analyz|analyse|audit|review|scan|security|vuln\w*|bugs?|cycle|inspect|check|debug|fix|lint|static|refactor|exploit|injection|xss|sqli|leak|hardcoded|secret)\w*\b|\b(?:check\s+karo|audit\s+karo|review\s+karo|debug\s+karo|fix\s+karo|dekho|galti|bug\s+dhundo|suraksha|jaanch|janch)\b|जांच|समीक्षा|विश्लेषण|सुरक्षा|बग|त्रुटि|गलती|डिबग|ठीक\s*कर|\b(?:analizar|revisar|auditar|depurar|seguridad|vulnerabilidad|corregir|errores)\b|\b(?:analyser|vérifier|auditer|déboguer|sécurité|vulnérabilité|corriger)\b|\b(?:prüfen|analysieren|sicherheit|fehler|schwachstelle|überprüfen)\b|\b(?:analisar|revisar|segurança|corrigir|verificar)\b|анализ|провер|безопасност|ошибк|уязвимост|审查|分析|检查|安全|漏洞|调试|監査|確認|セキュリティ|バグ|مراجعة|تحليل|فحص|أمان|ثغرة|تصحيح)/iu;

// Multilingual document/report/artifact generation intent
const DOC_GEN_INTENT_RE =
  /(?:\b(?:generate|create|export|save|build|produce|make|write|prepare|download)\b[^.\n]{0,50}\b(?:downloadable|csv|json|markdown|md|report|artifact|spreadsheet|file|table|summary\s+file)\b|\b(?:csv|json|markdown|report|file)\s+(?:banao|banaye|export\s+karo|generate\s+karo|download)\b|रिपोर्ट|फ़ाइल|फाइल|बनाओ|बनाएं|निर्यात|डाउनलोड|\b(?:generar|crear|exportar|descargar)\b[^.\n]{0,40}\b(?:csv|json|markdown|informe|reporte|archivo)\b|\b(?:générer|créer|exporter|télécharger)\b[^.\n]{0,40}\b(?:csv|json|markdown|rapport|fichier)\b|\b(?:erstellen|generieren|exportieren)\b[^.\n]{0,40}\b(?:csv|json|markdown|bericht|datei)\b|生成|导出|下载|报告|文件|作成|出力|レポート|تقرير|ملف|تصدير)/iu;

// Multilingual comparison intent
const COMPARE_INTENT_RE =
  /(?:\b(?:compare|diff|difference|overlap|versus|vs\.?|mismatch|changes?\s+between)\b|\b(?:compare\s+karo|antar|tulna|fark)\b|तुलना|अंतर|फर्क|\b(?:comparar|diferencia|comparer|différence|vergleichen|unterschied)\b|对比|比较|差異|比較|مقارنة|الفرق)/iu;

// Multilingual persistent memory intent
const MEMORY_INTENT_RE =
  /(?:\b(?:remember\s+(?:this|that|my|i\b)|save\s+(?:this\s+)?(?:to\s+)?memory|store\s+(?:this\s+)?(?:in\s+)?memory|recall|what\s+do\s+you\s+remember|forget\s+(?:this|that)|from\s+memory|yaad\s+rakh\w*|memory\s+me\s+(?:save|daal|rakh))\b|याद\s+रख|स्मृति|\b(?:recuerda|recordar|guardar\s+en\s+memoria|souviens|mémorise|merk\s+dir|speichere)\b|记住|记忆|覚えて|記憶|تذكر|ذاكرة)/iu;

// Explicit external web search/extract intent
const WEB_EXTRACT_INTENT_RE = /https:\/\/[^\s]+/i;

export interface AgentToolIntentClassification {
  shouldLoop: boolean;
  candidateCapabilities: ToolCapabilityTag[];
  reason: string;
}

/**
 * Semantic, multilingual tool-routing classifier used by Agent mode to engage
 * the Universal Tool Engine only when tools are genuinely useful.
 * - Handles code pasted WITHOUT Markdown fences (JS/TS/Python/SQL/Go/Rust/traces)
 * - Handles multilingual requests (English, Hindi/Hinglish, ES, FR, DE, PT, RU, ZH, JA, AR)
 * - Skips unnecessary planner LLM calls on trivial greetings even with MCP/plugins connected
 */
export function classifyAgentToolIntent(params: {
  kind: "assistant" | "agent";
  prompt: string;
  structured: boolean;
  hasExternalTools: boolean;
  externalToolNames?: string[];
  hasFiles: boolean;
  useAutonomousBrowserFlow?: boolean;
}): AgentToolIntentClassification {
  if (params.kind !== "agent" || params.structured) {
    return { shouldLoop: false, candidateCapabilities: [], reason: "non_agent_or_structured" };
  }
  if (params.useAutonomousBrowserFlow) {
    return { shouldLoop: false, candidateCapabilities: [], reason: "autonomous_browser_flow" };
  }
  const p = params.prompt.trim();
  if (!p) {
    return { shouldLoop: false, candidateCapabilities: [], reason: "empty_prompt" };
  }
  if (TRIVIAL_GREETING_RE.test(p) && !params.hasFiles) {
    return { shouldLoop: false, candidateCapabilities: [], reason: "trivial_greeting" };
  }

  const capabilities = new Set<ToolCapabilityTag>();
  const reasons: string[] = [];

  if (UNFENCED_CODE_RE.test(p) && CODE_AUDIT_INTENT_RE.test(p)) {
    capabilities.add("analysis");
    capabilities.add("read");
    reasons.push("static_code_analysis");
  }
  if (DOC_GEN_INTENT_RE.test(p)) {
    capabilities.add("document");
    capabilities.add("write");
    reasons.push("document_generation");
  }
  if (params.hasFiles && COMPARE_INTENT_RE.test(p)) {
    capabilities.add("file");
    capabilities.add("analysis");
    reasons.push("document_comparison");
  }
  if (MEMORY_INTENT_RE.test(p)) {
    capabilities.add("memory");
    reasons.push("memory_operation");
  }
  if (params.hasExternalTools) {
    // Gate the planner LLM call when external tools are registered: skip
    // unrelated general-knowledge questions that neither mention any tool
    // term/name nor express an action/external-data intent.
    const EXTERNAL_ACTION_RE =
      /(?:\b(?:use|call|run|fetch|search|find|lookup|look\s+up|check|query|get|list|create|update|delete|send|post|sync|open|read|write|save|export|import|ticket|issue|jira|slack|notion|linear|github|calendar|email|mail|drive|docs?|sheet|db|database|api|mcp|plugin|integration|crm|invoice|order|customer|user|project|repo|pull\s+request|pr|karo|bhejo|dikhao|dhundo|nikalo)\b|\b(?:buscar|crear|actualizar|eliminar|enviar|consultar|listar|obtener)\b|\b(?:chercher|créer|mettre\s+à\s+jour|supprimer|envoyer|lister|ouvrir)\b|\b(?:suchen|erstellen|aktualisieren|löschen|senden|auflisten|abrufen)\b|\b(?:procurar|criar|atualizar|excluir|enviar|listar|abrir)\b|खोज|भेज|दिखा|ढूंढ|बना|अपडेट|हटा|निकाल|получить|найти|создать|удалить|отправить|查询|搜索|创建|更新|删除|发送|调用|検索|作成|更新|削除|送信|取得|بحث|إنشاء|تحديث|حذف|إرسال|جلب)/iu;
    const lowerP = p.toLowerCase();
    const matchesToolName = Boolean(
      params.externalToolNames?.some((name) => {
        const parts = name
          .toLowerCase()
          .split(/[._-]+/)
          .filter((w) => w.length >= 3 && w !== "mcp" && w !== "plugin");
        return parts.some((w) => lowerP.includes(w));
      }),
    );
    if (matchesToolName || EXTERNAL_ACTION_RE.test(p)) {
      capabilities.add("external");
      capabilities.add("network");
      reasons.push("external_tools_relevant");
    }
  }
  if (params.hasFiles && CODE_AUDIT_INTENT_RE.test(p)) {
    capabilities.add("analysis");
    capabilities.add("file");
    reasons.push("attachment_analysis");
  }
  if (WEB_EXTRACT_INTENT_RE.test(p) && !params.useAutonomousBrowserFlow) {
    capabilities.add("network");
    capabilities.add("read");
    reasons.push("url_extract");
  }

  if (reasons.length === 0) {
    return { shouldLoop: false, candidateCapabilities: [], reason: "direct_response_fast_path" };
  }

  return {
    shouldLoop: true,
    candidateCapabilities: [...capabilities],
    reason: reasons.join(","),
  };
}

/**
 * Decides whether a request should enter the autonomous tool-calling Agent loop
 * or stay on the fast direct response path (minimizing model calls & latency).
 */
export function shouldUseAgentToolLoop(params: {
  kind: "assistant" | "agent";
  prompt: string;
  structured: boolean;
  hasExternalTools: boolean;
  externalToolNames?: string[];
  hasFiles: boolean;
  useAutonomousBrowserFlow?: boolean;
}): boolean {
  return classifyAgentToolIntent(params).shouldLoop;
}

