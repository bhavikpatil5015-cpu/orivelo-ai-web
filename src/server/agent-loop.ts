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
  adaptiveRetrieval?: boolean;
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
  /** Unexecuted calls remaining when paused at an approval gate (for durable resume). */
  remainingCalls: ToolCallRequest[];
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

function callFingerprint(call: ToolCallRequest): string {
  return `${call.toolName}:${canonicalJson(call.args ?? {})}`;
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

    // Deduplicate identical calls within the same batch AND skip previously succeeded
    // or non-retryably failed identical calls to prevent loops and wasted latency.
    const roundSeen = new Set<string>();
    const filteredCalls: ToolCallRequest[] = [];
    for (const call of decision.calls) {
      if(correctiveReadOnly&&!availableTools.some(t=>t.name===call.toolName))continue;
      const fp = callFingerprint(call);
      if (roundSeen.has(fp)) continue;
      if (executedFingerprints.has(fp) && round > 0) continue;
      if (nonRetryableFailedFingerprints.has(fp)) continue;
      roundSeen.add(fp);
      filteredCalls.push(call);
    }

    if (filteredCalls.length === 0) {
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

    const dagOutcome = await opts.engine.executeDag(filteredCalls, {
      userId: opts.userId,
      taskId: opts.taskId,
      conversationId: opts.conversationId,
      signal: opts.signal,
      permissions: opts.permissions,
      approvedCallKeys: opts.approvedCallKeys,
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
      const approvalCallIds = new Set(
        roundResults
          .filter((r) => r.status === "approval_required" && r.errorCode === "dependency_failed")
          .map((r) => r.callId),
      );
      remainingCalls = filteredCalls.filter((c) => approvalCallIds.has(c.callId));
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
    capabilities.add("external");
    capabilities.add("network");
    reasons.push("external_tools_available");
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
  hasFiles: boolean;
  useAutonomousBrowserFlow?: boolean;
}): boolean {
  return classifyAgentToolIntent(params).shouldLoop;
}

