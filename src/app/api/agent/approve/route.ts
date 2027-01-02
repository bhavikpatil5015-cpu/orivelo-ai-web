import { z } from "zod";
import { identity } from "@/server/auth";
import { registerBuiltinTools } from "@/server/builtin-tools";
import { registerUserMcpTools } from "@/server/mcp-store";
import { registerUserPluginTools } from "@/server/plugin-store";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { captureServerIncident } from "@/server/admin/telemetry";
import { sanitizeErrorMessage } from "@/server/intelligence";
import { body, checkDistributedRateLimit, getClientIp, Problem, route } from "@/server/security";
import { UniversalToolEngine } from "@/server/tool-engine";
import {
  buildAgentBudgetScopeKey,
  claimPendingTaskForResume,
  consumeToolApproval,
  createToolApproval,
  finalizeDurableToolExecution,
  getPendingTaskByApproval,
  recordApprovalExecutionStatus,
  recordToolAudit,
  reserveDurableToolExecution,
  savePendingTask,
  updatePendingTaskStatus,
} from "@/server/tool-governance-store";
import { checkSearchQuota, recordSearchUsage } from "@/server/usage";

export const dynamic = "force-dynamic";

const approvalSchema = z.strictObject({
  approvalId: z.string().uuid(),
  decision: z.enum(["approve", "deny"]),
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id, { checkMaintenance: true, allowAdminDuringMaintenance: true });
  const rl = await checkDistributedRateLimit("tool-approve", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many approval requests. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, approvalSchema, 4096);
  const approval = await consumeToolApproval(id, input.approvalId, input.decision);
  // A failed durable lookup is not equivalent to an absent continuation.
  const pendingTask = await getPendingTaskByApproval(id, approval.approvalId);
  if (input.decision === "approve" && pendingTask &&
      (pendingTask.status !== "awaiting_approval" || Date.parse(pendingTask.expiresAt) <= Date.now())) {
    throw new Problem(409, "This pending task is no longer awaiting approval.", {
      code: "approval_task_inactive",
    });
  }

  if (input.decision === "deny") {
    if (pendingTask) {
      await updatePendingTaskStatus(id, pendingTask.id, { status: "denied" }).catch(() => {});
    }
    await recordApprovalExecutionStatus(id, approval.approvalId, "denied").catch(() => {});
    return {
      ok: true,
      status: "denied",
      toolName: approval.toolName,
      continued: false,
    };
  }

  // Re-build user-scoped tool engine and verify current policies before executing.
  const engine = new UniversalToolEngine();
  registerBuiltinTools(engine, {
    searchQuotaCheck: () => checkSearchQuota(id),
    searchQuotaRecord: () => recordSearchUsage(id, approval.taskId),
  });
  const [mcpReg, pluginReg] = await Promise.all([
    registerUserMcpTools(id, engine),
    registerUserPluginTools(id, engine),
  ]);
  const permissions = { ...mcpReg.permissions, ...pluginReg.permissions };

  const currentPolicy = permissions[approval.toolName] ?? engine.get(approval.toolName)?.descriptor.defaultPermission;
  if (currentPolicy === "deny") {
    if (pendingTask) {
      await updatePendingTaskStatus(id, pendingTask.id, { status: "failed" }).catch(() => {});
    }
    await recordApprovalExecutionStatus(id, approval.approvalId, "denied_by_policy").catch(() => {});
    throw new Problem(403, `Tool "${approval.toolName}" is currently denied by your permission policy.`);
  }

  const canResumePendingTask = Boolean(
    pendingTask &&
      pendingTask.status === "awaiting_approval" &&
      pendingTask.remainingCalls.length > 0,
  );
  if (pendingTask) {
    await claimPendingTaskForResume(id, pendingTask.id);
  }

  const budgetScopeKey = buildAgentBudgetScopeKey({
    conversationId: pendingTask?.conversationId ?? approval.conversationId,
    promptId: pendingTask?.promptId,
    taskId: approval.taskId,
  });
  const sharedPreAuthorize = (p: {
    callId: string;
    toolName: string;
    source: "builtin" | "mcp" | "plugin";
    sourceId?: string;
    riskLevel: "low" | "medium" | "high" | "critical";
    inputDigest: string;
    idempotencyKey: string;
    isWrite: boolean;
    budgetCap: number;
  }) =>
    reserveDurableToolExecution({
      userId: id,
      scopeKey: budgetScopeKey,
      idempotencyKey: p.idempotencyKey,
      taskId: approval.taskId,
      callId: p.callId,
      toolName: p.toolName,
      source: p.source,
      sourceId: p.sourceId,
      riskLevel: p.riskLevel,
      inputDigest: p.inputDigest,
      isWrite: p.isWrite,
      budgetCap: p.budgetCap,
    });
  const sharedFinalizeAuth = async (p: {
    reservationId: string;
    status: "completed" | "failed" | "uncertain" | "denied";
    outputDigest?: string;
    errorCode?: string;
  }) => {
    const fin = await finalizeDurableToolExecution({
      userId: id,
      reservationId: p.reservationId,
      status: p.status,
      outputDigest: p.outputDigest,
      errorCode: p.errorCode,
    });
    if (!fin.ok) {
      void captureServerIncident({
        title: "Tool pre-authorization finalization failed",
        errorMessage: fin.error ?? "finalize_failed",
        errorCode: "preauth_finalize_failed",
        component: "tool-engine:approve",
        category: "database",
        severity: "high",
        requestId: approval.taskId,
      });
    }
  };

  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(35_000)]);
  const exactApprovalKeys = new Set<string>([approval.approvalId]);
  if (approval.inputDigest) {
    exactApprovalKeys.add(`${approval.toolName}:${approval.inputDigest}`);
  }

  const isSensitiveRisk = approval.riskLevel === "high" || approval.riskLevel === "critical";
  let auditIntegrityFailed = false;
  const result = await engine.executeOne(
    {
      callId: approval.approvalId,
      toolName: approval.toolName,
      args: approval.args,
      idempotencyKey: `approval:${approval.approvalId}`,
    },
    {
      userId: id,
      taskId: approval.taskId,
      conversationId: approval.conversationId,
      signal,
      permissions,
      approvedCallKeys: exactApprovalKeys,
      writeScopeKey: budgetScopeKey,
      maxWrites: 2,
      requirePreAuth: isSensitiveRisk,
      preAuthorize: sharedPreAuthorize,
      onFinalizeAuth: sharedFinalizeAuth,
      failClosedOnAuditError: isSensitiveRisk,
      onAudit: (ev) => recordToolAudit(id, approval.taskId, ev),
      onAuditError: (auditErr, ev) => {
        auditIntegrityFailed = true;
        void captureServerIncident({
          title: "Tool audit log write failed",
          errorMessage: sanitizeErrorMessage(auditErr),
          errorCode: "tool_audit_write_failed",
          component: `tool-engine:${ev.toolName}`,
          category: "database",
          severity: "high",
          requestId: approval.taskId,
        });
      },
    },
  );

  await recordApprovalExecutionStatus(id, approval.approvalId, result.status).catch(() => {});

  if (auditIntegrityFailed && isSensitiveRisk) {
    if (pendingTask) {
      await updatePendingTaskStatus(id, pendingTask.id, { status: "failed" }).catch(() => {});
    }
    throw new Problem(
      503,
      "Audit integrity check failed for this sensitive operation; result withheld.",
      { code: "audit_integrity_failure" },
    );
  }

  const artifacts: Array<Record<string, unknown>> = [];
  if (result.status === "ok" && result.toolName === "document.generate" && result.data && typeof result.data === "object") {
    artifacts.push(result.data as Record<string, unknown>);
  }

  // Continuation: safely resume any remaining dependent steps saved across Worker isolates.
  const continuationResults: Array<{ toolName: string; status: string; summary: string }> = [];
  let nextPendingApproval: Record<string, unknown> | undefined;

  let continuationAuditFailed = false;
  if (pendingTask && canResumePendingTask && result.status === "ok" && !signal.aborted) {
    const dag = await engine.executeDag(
      pendingTask.remainingCalls,
      {
        userId: id,
        taskId: approval.taskId,
        conversationId: pendingTask.conversationId,
        signal,
        permissions,
        writeScopeKey: budgetScopeKey,
        maxWrites: 2,
        preAuthorize: sharedPreAuthorize,
        onFinalizeAuth: sharedFinalizeAuth,
        failClosedOnAuditError: true,
        onApprovalRequired: async (nextAp, rawArgs, nextDigest) => {
          await createToolApproval(id, approval.taskId, nextAp, rawArgs, {
            inputDigest: nextDigest,
            conversationId: pendingTask.conversationId,
            pendingTaskId: pendingTask.id,
          });
        },
        onAudit: (ev) => recordToolAudit(id, approval.taskId, ev),
        onAuditError: (auditErr, ev) => {
          continuationAuditFailed = true;
          void captureServerIncident({
            title: "Tool audit log write failed",
            errorMessage: sanitizeErrorMessage(auditErr),
            errorCode: "tool_audit_write_failed",
            component: `tool-engine:${ev.toolName}`,
            category: "database",
            severity: "high",
            requestId: approval.taskId,
          });
        },
      },
      { maxWrites: 2 },
    );

    if (continuationAuditFailed) {
      await updatePendingTaskStatus(id, pendingTask.id, { status: "failed" }).catch(() => {});
      throw new Problem(
        503,
        "Audit integrity check failed during approval continuation; result withheld.",
        { code: "audit_integrity_failure" },
      );
    }

    for (const r of dag.results.values()) {
      continuationResults.push({
        toolName: r.toolName,
        status: r.status,
        summary: r.evidence.summary,
      });
      if (r.status === "ok" && r.toolName === "document.generate" && r.data && typeof r.data === "object") {
        artifacts.push(r.data as Record<string, unknown>);
      }
    }

    if (dag.pendingApprovals.length > 0) {
      const nextAp = dag.pendingApprovals[0]!;
      nextPendingApproval = nextAp as unknown as Record<string, unknown>;
      const skippedIds = new Set(
        [...dag.results.values()]
          .filter((r) => r.status === "approval_required" && r.errorCode === "dependency_failed")
          .map((r) => r.callId),
      );
      await savePendingTask({
        id: `${pendingTask.id}:cont:${nextAp.approvalId.slice(0, 8)}`,
        userId: id,
        conversationId: pendingTask.conversationId,
        promptId: pendingTask.promptId,
        goal: pendingTask.goal,
        approvalId: nextAp.approvalId,
        plan: pendingTask.plan,
        remainingCalls: pendingTask.remainingCalls.filter((c) => skippedIds.has(c.callId)),
        completedResults: [
          ...pendingTask.completedResults,
          { callId: approval.approvalId, toolName: result.toolName, status: result.status, summary: result.evidence.summary },
          ...continuationResults
            .filter((c) => c.status === "ok")
            .map((c, idx) => ({ callId: `cont_${idx}`, ...c })),
        ],
        status: "awaiting_approval",
        expiresAt: nextAp.expiresAt,
      }).catch(() => {});
      await updatePendingTaskStatus(id, pendingTask.id, { status: "completed" }).catch(() => {});
    } else {
      const allOk = continuationResults.every((c) => c.status === "ok");
      await updatePendingTaskStatus(id, pendingTask.id, {
        status: allOk ? "completed" : "failed",
        completedResults: [
          ...pendingTask.completedResults,
          { callId: approval.approvalId, toolName: result.toolName, status: result.status, summary: result.evidence.summary },
          ...continuationResults.map((c, idx) => ({ callId: `cont_${idx}`, ...c })),
        ],
        remainingCalls: [],
      }).catch(() => {});
    }
  } else if (pendingTask) {
    await updatePendingTaskStatus(id, pendingTask.id, {
      status: result.status === "ok" ? "completed" : signal.aborted ? "cancelled" : "failed",
    }).catch(() => {});
  }

  return {
    ok: result.status === "ok",
    status: result.status,
    toolName: result.toolName,
    summary: result.evidence.summary,
    data: result.data,
    error: result.error,
    durationMs: result.durationMs,
    continued: continuationResults.length > 0,
    continuationResults,
    ...(artifacts.length ? { artifacts } : {}),
    ...(nextPendingApproval ? { nextPendingApproval } : {}),
  };
});
