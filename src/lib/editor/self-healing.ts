/**
 * Orivelo AI — Phase 7.5 Self-Healing Debugging & Repair Workflow
 *
 * Implements the full explicit 8-stage operational pipeline:
 *   Analyze -> Reproduce -> Execute -> Diagnose -> Patch -> Retest -> Verify -> Deliver
 *
 * Reuses existing Orivelo modules (no duplicates):
 * - Blood Execution Engine (`evaluateSecurityPolicy`, `decideCheckpointRecovery`, `computeExecutionIdempotencyKey`)
 * - Execution Adapter (`executeProjectEntry` for JS/TS execution, honest Blood/Python modes)
 * - Patch Engine (`prepareMultiFileProposal`, `fingerprintChanges`)
 * - Regression Runner (`buildRegressionPlan`, `runRegressionPlan`)
 * - Fix Recovery (`analyzeFixFailure`, `createVerifiedRollbackCheckpoint`, `rollbackFilesToCheckpoint`)
 * - Crypto Integrity (`computeCheckpointSha256` / `verifyCheckpointSha256` via Web Crypto SHA-256)
 *
 * Guarantees:
 * - Bounded retries (0..3) and Blood FNV-1a patch fingerprint duplicate-loop prevention
 * - AbortSignal cancellation with SHA-256-verified rollback
 * - Durable checkpoint recovery via `TaskRecoveryStore`
 * - Never claims `"delivered"` with executed verification when only static analysis ran
 */

import {
  BloodExecutionEngine,
  defaultExecutionEngine,
  evaluateSecurityPolicy,
  type ExecutionBudget,
  type StructuredExecutionOutput,
} from "../blood/execution-engine.ts";
import type { ProjectCodeGraph } from "./codegraph.ts";
import {
  computeCheckpointSha256,
  verifyCheckpointSha256,
} from "./crypto-integrity.ts";
import { executeProjectEntry, type ExecutionScriptExecutor } from "./execution-adapter.ts";
import {
  analyzeFixFailure,
  createVerifiedRollbackCheckpoint,
  rollbackFilesToCheckpoint,
  type FixFailureAnalysis,
} from "./fix-recovery.ts";
import { fingerprintChanges, prepareMultiFileProposal } from "./patch-engine.ts";
import {
  buildRegressionPlan,
  runRegressionPlan,
  type IsolatedScriptExecutor,
  type RegressionReport,
} from "./regression-runner.ts";
import {
  createRecoverableTask,
  createTaskCheckpoint,
  type TaskRecoveryStore,
} from "./task-recovery.ts";
import type { EditorFileEntry, ProposalChangeInput } from "./types.ts";

export type HealingStage =
  | "analyze"
  | "reproduce"
  | "execute"
  | "diagnose"
  | "patch"
  | "retest"
  | "verify"
  | "deliver";

export interface HealingStageTrace {
  stage: HealingStage;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  summary: string;
  attempt?: number;
}

export type HealingDeliveryStatus =
  | "delivered"
  | "delivered_static_only"
  | "rolled_back"
  | "aborted_duplicate"
  | "cancelled"
  | "failed";

export interface SelfHealingResult {
  ok: boolean;
  status: HealingDeliveryStatus;
  taskId: string;
  compilerExecuted: boolean;
  executionMode: StructuredExecutionOutput["executionMode"];
  stages: HealingStageTrace[];
  attempts: number;
  finalFiles: EditorFileEntry[];
  rollbackVerified: boolean;
  checkpointSha256: string;
  baselineExecution?: StructuredExecutionOutput;
  finalExecution?: StructuredExecutionOutput;
  finalRegression?: RegressionReport;
  lastDiagnosis?: FixFailureAnalysis;
  summary: string;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function snapshotPayloadForSha(files: ReadonlyArray<EditorFileEntry>): Record<string, unknown> {
  return {
    files: [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ path: f.path, revision: f.revision, len: f.content.length, content: f.content })),
  };
}

/**
 * Runs the complete 8-stage Analyze -> Reproduce -> Execute -> Diagnose -> Patch ->
 * Retest -> Verify -> Deliver self-healing workflow.
 */
export async function runSelfHealingWorkflow(options: {
  projectId: string;
  entryPath: string;
  initialFiles: ReadonlyArray<EditorFileEntry>;
  codeGraph?: ProjectCodeGraph;
  taskStore?: TaskRecoveryStore;
  executeJs: ExecutionScriptExecutor | IsolatedScriptExecutor;
  maxRetries?: number;
  budget?: Partial<ExecutionBudget>;
  signal?: AbortSignal;
  engine?: BloodExecutionEngine;
  proposePatch: (ctx: {
    attempt: number;
    diagnosis: FixFailureAnalysis;
    execution: StructuredExecutionOutput;
    files: ReadonlyArray<EditorFileEntry>;
  }) => Promise<{ summary: string; changes: ProposalChangeInput[] } | null>;
}): Promise<SelfHealingResult> {
  const maxRetries = Math.max(0, Math.min(3, options.maxRetries ?? 2));
  const engine = options.engine ?? defaultExecutionEngine;
  const stages: HealingStageTrace[] = [];
  const task = createRecoverableTask({
    projectId: options.projectId,
    kind: "fix_loop",
    maxAttempts: maxRetries + 1,
    payload: { entryPath: options.entryPath },
  });
  await options.taskStore?.put(task);

  let workingFiles: EditorFileEntry[] = options.initialFiles.map((f) => ({ ...f }));
  const initialSha256 = await computeCheckpointSha256(
    0,
    [],
    false,
    snapshotPayloadForSha(workingFiles),
  );

  const recordStage = (
    stage: HealingStage,
    status: HealingStageTrace["status"],
    tStart: number,
    summary: string,
    attempt?: number,
  ) => {
    stages.push({
      stage,
      status,
      durationMs: +(nowMs() - tStart).toFixed(2),
      summary,
      ...(attempt !== undefined ? { attempt } : {}),
    });
  };

  const abortIfCancelled = async (rollbackVerified = true): Promise<SelfHealingResult | null> => {
    if (!options.signal?.aborted) return null;
    recordStage("verify", "failed", nowMs(), "Cancelled by caller.");
    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: "rolled_back",
        lastError: "Cancelled by user.",
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      ok: false,
      status: "cancelled",
      taskId: task.id,
      compilerExecuted: false,
      executionMode: "executed",
      stages,
      attempts: 0,
      finalFiles: workingFiles,
      rollbackVerified,
      checkpointSha256: initialSha256,
      summary: "Workflow cancelled; working files remain intact.",
    };
  };

  // Stage 1: Analyze (security policy + entry inspection)
  const tAnalyze = nowMs();
  const policy = evaluateSecurityPolicy({
    projectId: options.projectId,
    files: workingFiles,
    budget: options.budget,
  });
  if (!policy.ok) {
    recordStage("analyze", "failed", tAnalyze, `Blocked by security policy: ${policy.violations.filter((v) => v.severity === "block").map((v) => v.code).join(", ")}`);
    return {
      ok: false,
      status: "failed",
      taskId: task.id,
      compilerExecuted: false,
      executionMode: "executed",
      stages,
      attempts: 0,
      finalFiles: workingFiles,
      rollbackVerified: true,
      checkpointSha256: initialSha256,
      summary: "Security policy blocked workflow before execution.",
    };
  }
  recordStage("analyze", "passed", tAnalyze, `Analyzed ${workingFiles.length} file(s); policy OK.`);

  const c1 = await abortIfCancelled();
  if (c1) return c1;

  // Stage 2: Reproduce (baseline execution/test check)
  const tRepro = nowMs();
  const baselineExec = await executeProjectEntry({
    projectId: options.projectId,
    entryPath: options.entryPath,
    files: workingFiles,
    executeJs: options.executeJs,
    budget: options.budget,
    signal: options.signal,
    engine,
  });

  if (baselineExec.cancelled) {
    recordStage("reproduce", "failed", tRepro, "Cancelled during reproduction.");
    return {
      ok: false,
      status: "cancelled",
      taskId: task.id,
      compilerExecuted: false,
      executionMode: baselineExec.executionMode,
      stages,
      attempts: 0,
      finalFiles: workingFiles,
      rollbackVerified: true,
      checkpointSha256: initialSha256,
      baselineExecution: baselineExec,
      summary: "Workflow cancelled during baseline reproduction.",
    };
  }

  // Honest handling of static-only (Blood) or unsupported (Python) runtimes:
  // never pretend execution succeeded or run speculative patching against missing compilers.
  if (baselineExec.executionMode !== "executed") {
    recordStage(
      "reproduce",
      baselineExec.ok ? "passed" : "failed",
      tRepro,
      `Runtime mode is "${baselineExec.executionMode}" (compilerExecuted=false).`,
    );
    recordStage("execute", "skipped", nowMs(), "Compiler/interpreter unavailable in this runtime.");
    recordStage("deliver", baselineExec.ok ? "passed" : "failed", nowMs(), "Delivered honest non-executed status.");
    return {
      ok: baselineExec.ok,
      status: baselineExec.ok ? "delivered_static_only" : "failed",
      taskId: task.id,
      compilerExecuted: false,
      executionMode: baselineExec.executionMode,
      stages,
      attempts: 0,
      finalFiles: workingFiles,
      rollbackVerified: true,
      checkpointSha256: initialSha256,
      baselineExecution: baselineExec,
      finalExecution: baselineExec,
      summary:
        baselineExec.executionMode === "static-preflight-only"
          ? "Static preflight completed (compiler was NOT executed)."
          : "Runtime unsupported in zero-cost sandbox; no code was executed.",
    };
  }

  recordStage(
    "reproduce",
    "passed",
    tRepro,
    baselineExec.ok ? "Baseline entry passed cleanly." : `Reproduced failure: ${baselineExec.stderr[0] ?? "runtime error"}`,
  );

  // Stage 3: Execute (confirm regression suite state)
  const tExec = nowMs();
  const basePlan = buildRegressionPlan(
    options.projectId,
    [options.entryPath],
    workingFiles,
    options.codeGraph,
  );
  const baseReg =
    basePlan.jsTestPaths.length > 0
      ? await runRegressionPlan(basePlan, workingFiles, {
          executeJs: options.executeJs as IsolatedScriptExecutor,
          timeoutMs: options.budget?.maxTimeoutMs ?? 4_000,
        })
      : undefined;
  const baselinePassed = baselineExec.ok && (!baseReg || baseReg.ok);
  recordStage(
    "execute",
    baselinePassed ? "passed" : "failed",
    tExec,
    baselinePassed
      ? `Executed ${options.entryPath} (${baseReg ? `${baseReg.totalPassed} regression test(s) passed` : "no test files"}).`
      : `Failure confirmed (${!baselineExec.ok ? baselineExec.stderr[0] ?? "runtime error" : `${baseReg?.totalFailed ?? 0} failing test(s)`}).`,
  );

  // If everything already passes cleanly, go straight to Verify -> Deliver
  if (baselinePassed) {
    const tVer = nowMs();
    const okSha = await verifyCheckpointSha256(
      initialSha256,
      0,
      [],
      false,
      snapshotPayloadForSha(workingFiles),
    );
    recordStage("verify", okSha ? "passed" : "failed", tVer, okSha ? "Execution and integrity verified." : "Integrity mismatch.");
    recordStage("deliver", okSha ? "passed" : "failed", nowMs(), okSha ? "Delivered verified result." : "Blocked delivery.");
    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: okSha ? "completed" : "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      ok: okSha,
      status: okSha ? "delivered" : "failed",
      taskId: task.id,
      compilerExecuted: true,
      executionMode: "executed",
      stages,
      attempts: 0,
      finalFiles: workingFiles,
      rollbackVerified: okSha,
      checkpointSha256: initialSha256,
      baselineExecution: baselineExec,
      finalExecution: baselineExec,
      finalRegression: baseReg,
      summary: okSha ? "Executed and verified with zero failures." : "Integrity check failed.",
    };
  }

  // Stages 4–7: Bounded Diagnose -> Patch -> Retest -> Verify loop
  const seenFingerprints = new Set<string>();
  let lastExec = baselineExec;
  let lastReg = baseReg;
  let lastDiagnosis: FixFailureAnalysis | undefined;
  let attemptCount = 0;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const cancelled = await abortIfCancelled();
    if (cancelled) return cancelled;

    attemptCount = attempt;

    // Stage 4: Diagnose
    const tDiag = nowMs();
    const entryFile = workingFiles.find((f) => f.path === options.entryPath);
    const diagnosis = analyzeFixFailure({
      errorMessage: lastExec.stderr.join("\n"),
      regressionReport: lastReg && !lastReg.ok ? lastReg : undefined,
      filePath: options.entryPath,
      fileContent: entryFile?.content,
    });
    lastDiagnosis = diagnosis;
    recordStage("diagnose", "passed", tDiag, `[${diagnosis.category}] ${diagnosis.summary}`, attempt);

    // Stage 5: Patch
    const tPatch = nowMs();
    const proposed = await options.proposePatch({
      attempt,
      diagnosis,
      execution: lastExec,
      files: workingFiles,
    });
    if (!proposed || proposed.changes.length === 0) {
      recordStage("patch", "failed", tPatch, "No patch proposal returned.", attempt);
      break;
    }

    const proposal = prepareMultiFileProposal({
      proposalId: `${task.id}-heal-${attempt}`,
      projectId: options.projectId,
      projectRevision: attempt,
      summary: proposed.summary,
      changes: proposed.changes,
      files: workingFiles,
      codeGraph: options.codeGraph,
    });
    const prepared = proposal.prepared ?? [];
    const conflicts = proposal.conflicts ?? [];
    if (conflicts.length > 0 || prepared.some((p) => Boolean(p.error))) {
      recordStage("patch", "failed", tPatch, `Patch rejected: ${conflicts.map((c) => c.message).join("; ")}`, attempt);
      lastExec = {
        ...lastExec,
        ok: false,
        stderr: conflicts.map((c) => c.message),
      };
      if (attempt > maxRetries) break;
      continue;
    }

    const fp = fingerprintChanges(prepared);
    if (seenFingerprints.has(fp)) {
      recordStage("patch", "failed", tPatch, `Duplicate patch fingerprint (${fp}) blocked to prevent infinite loop.`, attempt);
      const intact = await verifyCheckpointSha256(
        initialSha256,
        0,
        [],
        false,
        snapshotPayloadForSha(workingFiles),
      );
      if (options.taskStore) {
        await options.taskStore.put({
          ...task,
          status: "rolled_back",
          attempt,
          lastError: `Duplicate patch fingerprint ${fp} aborted.`,
          updatedAt: new Date().toISOString(),
        });
      }
      return {
        ok: false,
        status: "aborted_duplicate",
        taskId: task.id,
        compilerExecuted: true,
        executionMode: "executed",
        stages,
        attempts: attempt,
        finalFiles: workingFiles,
        rollbackVerified: intact,
        checkpointSha256: initialSha256,
        baselineExecution: baselineExec,
        finalExecution: lastExec,
        finalRegression: lastReg,
        lastDiagnosis: analyzeFixFailure({ errorMessage: "Duplicate patch fingerprint aborted." }),
        summary: `Aborted duplicate repair loop (fingerprint ${fp}). Working files verified intact.`,
      };
    }
    seenFingerprints.add(fp);

    const affectedTargets = prepared.flatMap((p) =>
      p.targetPath ? [p.path, p.targetPath] : [p.path],
    );
    const rollbackCp = createVerifiedRollbackCheckpoint(
      options.projectId,
      affectedTargets,
      workingFiles,
    );
    const prePatchSha = await computeCheckpointSha256(
      attempt,
      affectedTargets,
      true,
      snapshotPayloadForSha(workingFiles),
    );

    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: "running",
        attempt,
        checkpoint: createTaskCheckpoint(attempt, affectedTargets, true, {
          sha256: prePatchSha,
          fingerprint: fp,
        }),
        updatedAt: new Date().toISOString(),
      });
    }

    // Apply prepared changes in deterministic safe order
    const fileMap = new Map(workingFiles.map((f) => [f.path, { ...f }]));
    const changedPaths: string[] = [];
    for (const item of prepared) {
      if (item.operation === "create" || item.operation === "modify") {
        const prev = fileMap.get(item.path);
        fileMap.set(item.path, {
          id: prev?.id ?? `new:${item.path}`,
          projectId: options.projectId,
          path: item.path,
          kind: "file",
          language: item.language,
          content: item.proposedContent,
          byteSize: new TextEncoder().encode(item.proposedContent).byteLength,
          contentHash: "",
          revision: (prev?.revision ?? 0) + 1,
          updatedAt: new Date().toISOString(),
          loaded: true,
        });
        changedPaths.push(item.path);
      } else if (item.operation === "rename" && item.targetPath) {
        const prev = fileMap.get(item.path);
        if (prev) {
          fileMap.delete(item.path);
          fileMap.set(item.targetPath, {
            ...prev,
            path: item.targetPath,
            revision: prev.revision + 1,
            updatedAt: new Date().toISOString(),
          });
          changedPaths.push(item.path, item.targetPath);
        }
      } else if (item.operation === "delete") {
        fileMap.delete(item.path);
        changedPaths.push(item.path);
      }
    }
    const candidateFiles = Array.from(fileMap.values());
    recordStage("patch", "passed", tPatch, `Applied ${prepared.length} change(s) (${fp}).`, attempt);

    // Stage 6: Retest (re-execute entry + impacted regression suite)
    const tRetest = nowMs();
    if (options.signal?.aborted) {
      const rolled = rollbackFilesToCheckpoint(rollbackCp, candidateFiles);
      workingFiles = rolled.files;
      const shaOk = await verifyCheckpointSha256(
        prePatchSha,
        attempt,
        affectedTargets,
        true,
        snapshotPayloadForSha(workingFiles),
      );
      recordStage("retest", "failed", tRetest, "Cancelled during retest; rolled back.", attempt);
      return {
        ok: false,
        status: "cancelled",
        taskId: task.id,
        compilerExecuted: true,
        executionMode: "executed",
        stages,
        attempts: attempt,
        finalFiles: workingFiles,
        rollbackVerified: rolled.verified && shaOk,
        checkpointSha256: prePatchSha,
        baselineExecution: baselineExec,
        summary: "Cancelled during retest and rolled back cleanly.",
      };
    }

    const retestExec = await executeProjectEntry({
      projectId: options.projectId,
      entryPath: options.entryPath,
      files: candidateFiles,
      executeJs: options.executeJs,
      budget: options.budget,
      signal: options.signal,
      engine,
    });
    const plan = buildRegressionPlan(
      options.projectId,
      changedPaths,
      candidateFiles,
      options.codeGraph,
    );
    const retestReg =
      plan.jsTestPaths.length > 0
        ? await runRegressionPlan(plan, candidateFiles, {
            executeJs: options.executeJs as IsolatedScriptExecutor,
            timeoutMs: options.budget?.maxTimeoutMs ?? 4_000,
          })
        : undefined;
    lastExec = retestExec;
    lastReg = retestReg;

    const retestPassed = retestExec.ok && (!retestReg || retestReg.ok);
    recordStage(
      "retest",
      retestPassed ? "passed" : "failed",
      tRetest,
      retestPassed
        ? `Entry passed${retestReg ? ` + ${retestReg.totalPassed} regression test(s) passed` : ""}.`
        : `Retest failed (${!retestExec.ok ? retestExec.stderr[0] ?? "runtime error" : `${retestReg?.totalFailed ?? 0} test failure(s)`}).`,
      attempt,
    );

    if (retestPassed) {
      // Stage 7: Verify
      const tVerify = nowMs();
      workingFiles = candidateFiles;
      const finalSha = await computeCheckpointSha256(
        attempt,
        changedPaths,
        true,
        snapshotPayloadForSha(workingFiles),
      );
      recordStage("verify", "passed", tVerify, `Verified real execution & SHA-256 checkpoint ${finalSha.slice(0, 12)}…`, attempt);

      // Stage 8: Deliver
      recordStage("deliver", "passed", nowMs(), `Delivered verified fix in ${attempt} attempt(s).`, attempt);
      if (options.taskStore) {
        await options.taskStore.put({
          ...task,
          status: "completed",
          attempt,
          leaseOwner: null,
          leaseExpiresAt: null,
          checkpoint: createTaskCheckpoint(attempt, changedPaths, true, {
            sha256: finalSha,
            fingerprint: fp,
          }),
          updatedAt: new Date().toISOString(),
        });
      }
      return {
        ok: true,
        status: "delivered",
        taskId: task.id,
        compilerExecuted: true,
        executionMode: "executed",
        stages,
        attempts: attempt,
        finalFiles: workingFiles,
        rollbackVerified: true,
        checkpointSha256: finalSha,
        baselineExecution: baselineExec,
        finalExecution: retestExec,
        finalRegression: retestReg,
        lastDiagnosis,
        summary: `Verified fix delivered after ${attempt} attempt(s).`,
      };
    }

    // Retest failed -> atomic reverse-order rollback + SHA-256 verification!
    const tRb = nowMs();
    const rolled = rollbackFilesToCheckpoint(rollbackCp, candidateFiles);
    workingFiles = rolled.files;
    const shaOk = await verifyCheckpointSha256(
      prePatchSha,
      attempt,
      affectedTargets,
      true,
      snapshotPayloadForSha(workingFiles),
    );
    const verified = rolled.verified && shaOk;
    recordStage(
      "verify",
      "failed",
      tRb,
      verified ? "Rolled back unsuccessful patch (SHA-256 verified)." : "Rollback integrity mismatch!",
      attempt,
    );
    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: "rolled_back",
        attempt,
        lastError: retestExec.stderr[0] ?? "Regression retest failed.",
        updatedAt: new Date().toISOString(),
      });
    }
    if (attempt > maxRetries) break;
  }

  const finalShaOk = await verifyCheckpointSha256(
    initialSha256,
    0,
    [],
    false,
    snapshotPayloadForSha(workingFiles),
  );
  recordStage("deliver", "failed", nowMs(), `Self-healing exhausted after ${attemptCount} attempt(s); rolled back.`);
  return {
    ok: false,
    status: "rolled_back",
    taskId: task.id,
    compilerExecuted: true,
    executionMode: "executed",
    stages,
    attempts: attemptCount,
    finalFiles: workingFiles,
    rollbackVerified: finalShaOk,
    checkpointSha256: initialSha256,
    baselineExecution: baselineExec,
    finalExecution: lastExec,
    finalRegression: lastReg,
    lastDiagnosis,
    summary: `Repair exhausted after ${attemptCount} attempt(s); all changes rolled back.`,
  };
}
