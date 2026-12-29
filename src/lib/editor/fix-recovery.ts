/**
 * Orivelo AI — P1 Failed Fix Analysis, Safe Rollback & Controlled Retry Engine
 *
 * Combines Requirements 1–4 into a closed-loop, self-verifying fix pipeline:
 * 1. Checkpoints pre-fix files with Blood WASM FNV-1a integrity hashes
 * 2. Applies multi-file patches in safe deterministic order
 * 3. Runs Blood WASM structural/cycle verification + automatic regression tests
 * 4. On any failure: rolls back atomically in reverse order, verifies every
 *    restored file matches its pre-fix Blood checksum, classifies the failure,
 *    blocks duplicate retry loops, and retries up to `maxRetries` with structured feedback.
 */

import { analyzeBloodSource, parseBloodCompilerOutput } from "../blood/diagnostics.ts";
import { bloodAnalyzeTokenStats, bloodFnv1a32 } from "../blood/runtime.ts";
import type { ProjectCodeGraph } from "./codegraph.ts";
import {
  fingerprintChanges,
  prepareMultiFileProposal,
} from "./patch-engine.ts";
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

export type FixFailureCategory =
  | "patch_mismatch"
  | "syntax_delimiter_error"
  | "blood_diagnostic"
  | "dependency_cycle"
  | "module_resolution_error"
  | "regression_failure"
  | "runtime_timeout"
  | "duplicate_attempt"
  | "conflict_stale"
  | "unknown_error";

export type RetryStrategy =
  | "adjust_patch_context"
  | "fix_syntax"
  | "resolve_import"
  | "fix_regression"
  | "rebase_and_reapply"
  | "abort";

export interface FixFailureAnalysis {
  category: FixFailureCategory;
  retryStrategy: RetryStrategy;
  retryable: boolean;
  summary: string;
  details: string[];
  feedbackPrompt: string;
}

export interface VerifiedFileSnapshot {
  path: string;
  existed: boolean;
  content: string;
  language: EditorFileEntry["language"];
  revision: number;
  checksum: string;
}

export interface VerifiedRollbackCheckpoint {
  id: string;
  projectId: string;
  snapshots: VerifiedFileSnapshot[];
  aggregateChecksum: string;
  createdAt: string;
}

export interface FixAttemptLog {
  attempt: number;
  fingerprint: string;
  status: "applied_and_passed" | "rolled_back" | "aborted_duplicate" | "prepare_failed";
  failure?: FixFailureAnalysis;
  regressionReport?: RegressionReport;
  rollbackVerified?: boolean;
}

export interface ControlledRetryResult {
  ok: boolean;
  finalStatus: "completed" | "rolled_back" | "aborted";
  taskId: string;
  attempts: FixAttemptLog[];
  finalFiles: EditorFileEntry[];
  lastFailure?: FixFailureAnalysis;
  lastRegression?: RegressionReport;
}

/**
 * Classifies a failed fix attempt into a structured root-cause analysis and retry directive.
 */
export function analyzeFixFailure(input: {
  errorMessage?: string;
  conflictMessages?: string[];
  regressionReport?: RegressionReport;
  fileContent?: string;
  filePath?: string;
}): FixFailureAnalysis {
  const details: string[] = [...(input.conflictMessages ?? [])];
  const combined = `${input.errorMessage ?? ""}\n${details.join("\n")}`;
  const lower = combined.toLowerCase();

  if (input.regressionReport && !input.regressionReport.ok) {
    const failedLines = input.regressionReport.results
      .filter((r) => !r.passed)
      .map((r) => `${r.path}: ${r.error ?? "failed"}`);
    details.push(...failedLines);
    const hasBloodErr = input.regressionReport.results.some((r) => !r.passed && r.kind === "blood-static");
    const category: FixFailureCategory = hasBloodErr ? "blood_diagnostic" : "regression_failure";
    return {
      category,
      retryStrategy: hasBloodErr ? "fix_syntax" : "fix_regression",
      retryable: true,
      summary: `${failedLines.length} regression check(s) failed after applying patch.`,
      details,
      feedbackPrompt: `Previous patch was rolled back because regression checks failed:\n${failedLines.join("\n")}\nFix the root cause without breaking existing tests.`,
    };
  }

  if (input.filePath && /\.blood$/i.test(input.filePath) && input.fileContent) {
    const parsed = [
      ...parseBloodCompilerOutput(combined),
      ...analyzeBloodSource(input.fileContent, input.filePath),
    ].filter((d) => d.severity === "error");
    if (parsed.length > 0) {
      const msgs = parsed.map((d) => `[${d.code}] ${d.message}${d.suggestedFix ? ` (${d.suggestedFix})` : ""}`);
      return {
        category: "blood_diagnostic",
        retryStrategy: "fix_syntax",
        retryable: true,
        summary: `Blood diagnostic error in ${input.filePath}.`,
        details: msgs,
        feedbackPrompt: `Blood v0.0.26 rejected the patch:\n${msgs.join("\n")}\nUse valid v0.0.26 syntax (no \`let mut\`, no \`use\`, full qualified paths).`,
      };
    }
  }

  if (input.fileContent && /(?:unbalanced|delimiter|syntax)/i.test(combined)) {
    const st = bloodAnalyzeTokenStats(input.fileContent);
    return {
      category: "syntax_delimiter_error",
      retryStrategy: "fix_syntax",
      retryable: true,
      summary: `Syntax/delimiter imbalance detected (braces=${st.braceBalance}, parens=${st.parenBalance}, brackets=${st.bracketBalance}).`,
      details,
      feedbackPrompt: `Previous patch introduced unbalanced delimiters (braces=${st.braceBalance}, parens=${st.parenBalance}, brackets=${st.bracketBalance}). Balance all brackets/braces/parens.`,
    };
  }

  if (lower.includes("circular") || lower.includes("cycle")) {
    return {
      category: "dependency_cycle",
      retryStrategy: "resolve_import",
      retryable: true,
      summary: "Circular dependency detected across modified modules.",
      details,
      feedbackPrompt: "Previous patch introduced a circular import. Break the cycle by extracting shared code or reversing one dependency.",
    };
  }

  if (lower.includes("timed out") || lower.includes("timeout")) {
    return {
      category: "runtime_timeout",
      retryStrategy: "fix_regression",
      retryable: true,
      summary: "Regression test execution timed out.",
      details,
      feedbackPrompt: "Previous patch caused an infinite loop or timeout. Check loop termination conditions.",
    };
  }

  if (lower.includes("not found") || lower.includes("blocked_specifier") || lower.includes("module")) {
    return {
      category: "module_resolution_error",
      retryStrategy: "resolve_import",
      retryable: true,
      summary: "Module import could not be resolved in the project.",
      details,
      feedbackPrompt: `Import resolution failed:\n${details.join("\n")}\nUse valid relative paths to existing project files.`,
    };
  }

  if (lower.includes("concurrent") || lower.includes("unsaved") || lower.includes("revision")) {
    return {
      category: "conflict_stale",
      retryStrategy: "rebase_and_reapply",
      retryable: false,
      summary: "File changed concurrently or has unsaved local edits.",
      details,
      feedbackPrompt: "Rebase patch against the latest saved file revisions before retrying.",
    };
  }

  if (lower.includes("did not match") || lower.includes("multiple locations") || lower.includes("hunk")) {
    return {
      category: "patch_mismatch",
      retryStrategy: "adjust_patch_context",
      retryable: true,
      summary: "Patch hunk failed to match unique target context.",
      details,
      feedbackPrompt: `Patch mismatch:\n${details.join("\n")}\nInclude more unique surrounding context lines in each search block.`,
    };
  }

  if (lower.includes("duplicate")) {
    return {
      category: "duplicate_attempt",
      retryStrategy: "abort",
      retryable: false,
      summary: "Identical failing patch fingerprint repeated; aborting retry loop.",
      details,
      feedbackPrompt: "Do not repeat an identical failing patch.",
    };
  }

  return {
    category: "unknown_error",
    retryStrategy: "adjust_patch_context",
    retryable: true,
    summary: input.errorMessage?.slice(0, 200) || "Fix attempt failed.",
    details,
    feedbackPrompt: `Previous fix failed: ${input.errorMessage ?? "unknown error"}. Adjust the patch and retry.`,
  };
}

function fileChecksum(content: string): string {
  return bloodFnv1a32(content).toString(16).padStart(8, "0");
}

function aggregateChecksum(snapshots: ReadonlyArray<VerifiedFileSnapshot>): string {
  const s = [...snapshots]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((x) => `${x.path}:${x.existed ? 1 : 0}:${x.revision}:${x.checksum}`)
    .join("|");
  return fileChecksum(s);
}

/**
 * Captures a Blood WASM checksum-verified snapshot for safe rollback.
 */
export function createVerifiedRollbackCheckpoint(
  projectId: string,
  targetPaths: ReadonlyArray<string>,
  currentFiles: ReadonlyArray<EditorFileEntry>,
): VerifiedRollbackCheckpoint {
  const byPath = new Map(
    currentFiles.filter((f) => f.projectId === projectId).map((f) => [f.path, f]),
  );
  const snapshots: VerifiedFileSnapshot[] = [...new Set(targetPaths)].map((p) => {
    const existing = byPath.get(p);
    if (!existing) {
      return {
        path: p,
        existed: false,
        content: "",
        language: "plaintext",
        revision: 0,
        checksum: fileChecksum(""),
      };
    }
    return {
      path: p,
      existed: true,
      content: existing.content,
      language: existing.language,
      revision: existing.revision,
      checksum: fileChecksum(existing.content),
    };
  });
  return {
    id: crypto.randomUUID(),
    projectId,
    snapshots,
    aggregateChecksum: aggregateChecksum(snapshots),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Performs deterministic reverse-order rollback and verifies every restored file's
 * Blood WASM FNV-1a checksum matches the pre-fix snapshot.
 */
export function rollbackFilesToCheckpoint(
  checkpoint: VerifiedRollbackCheckpoint,
  currentFiles: ReadonlyArray<EditorFileEntry>,
): { files: EditorFileEntry[]; verified: boolean } {
  const next = new Map<string, EditorFileEntry>(
    currentFiles.map((f) => [`${f.projectId}:${f.path}`, { ...f }]),
  );
  for (let i = checkpoint.snapshots.length - 1; i >= 0; i--) {
    const snap = checkpoint.snapshots[i]!;
    const key = `${checkpoint.projectId}:${snap.path}`;
    if (!snap.existed) {
      next.delete(key);
    } else {
      const existing = next.get(key);
      next.set(key, {
        id: existing?.id ?? `restored:${snap.path}`,
        projectId: checkpoint.projectId,
        path: snap.path,
        kind: "file",
        language: snap.language,
        content: snap.content,
        byteSize: new TextEncoder().encode(snap.content).byteLength,
        contentHash: snap.checksum,
        revision: snap.revision,
        updatedAt: new Date().toISOString(),
        loaded: true,
      });
    }
  }
  const restored = Array.from(next.values());
  const verified =
    aggregateChecksum(checkpoint.snapshots) === checkpoint.aggregateChecksum &&
    checkpoint.snapshots.every((snap) => {
      const cur = next.get(`${checkpoint.projectId}:${snap.path}`);
      if (!snap.existed) return !cur;
      return Boolean(cur && fileChecksum(cur.content) === snap.checksum);
    });
  return { files: restored, verified };
}

/**
 * Executes a proposed multi-file fix with automatic checkpointing, regression testing,
 * root-cause failure analysis, verified rollback, duplicate-loop prevention, and bounded retry.
 */
export async function executeFixWithControlledRetry(options: {
  projectId: string;
  initialFiles: ReadonlyArray<EditorFileEntry>;
  codeGraph?: ProjectCodeGraph;
  taskStore?: TaskRecoveryStore;
  executeJs: IsolatedScriptExecutor;
  baselineResults?: ReadonlyMap<string, boolean> | null;
  maxRetries?: number;
  proposeAttempt: (
    attempt: number,
    feedback: FixFailureAnalysis | null,
  ) => Promise<{ summary: string; changes: ProposalChangeInput[] }>;
}): Promise<ControlledRetryResult> {
  const maxRetries = Math.max(0, Math.min(3, options.maxRetries ?? 2));
  const task = createRecoverableTask({
    projectId: options.projectId,
    kind: "fix_loop",
    maxAttempts: maxRetries + 1,
  });
  await options.taskStore?.put(task);

  const seenFingerprints = new Set<string>();
  const attempts: FixAttemptLog[] = [];
  let workingFiles: EditorFileEntry[] = options.initialFiles.map((f) => ({ ...f }));
  let lastFailure: FixFailureAnalysis | undefined;
  let lastRegression: RegressionReport | undefined;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const proposed = await options.proposeAttempt(attempt, lastFailure ?? null);
    const proposal = prepareMultiFileProposal({
      proposalId: `${task.id}-a${attempt}`,
      projectId: options.projectId,
      projectRevision: attempt,
      summary: proposed.summary,
      changes: proposed.changes,
      files: workingFiles,
      codeGraph: options.codeGraph,
    });

    const conflicts = proposal.conflicts ?? [];
    const prepared = proposal.prepared ?? [];

    if (conflicts.length > 0 || prepared.some((p) => Boolean(p.error))) {
      const analysis = analyzeFixFailure({
        conflictMessages: conflicts.map((c) => c.message),
      });
      attempts.push({
        attempt,
        fingerprint: fingerprintChanges(prepared),
        status: "prepare_failed",
        failure: analysis,
      });
      lastFailure = analysis;
      if (!analysis.retryable || attempt > maxRetries) break;
      continue;
    }

    const fp = fingerprintChanges(prepared);
    if (seenFingerprints.has(fp)) {
      const dupAnalysis = analyzeFixFailure({
        errorMessage: "Duplicate failing patch fingerprint detected.",
      });
      attempts.push({
        attempt,
        fingerprint: fp,
        status: "aborted_duplicate",
        failure: dupAnalysis,
      });
      lastFailure = dupAnalysis;
      break;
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

    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: "running",
        attempt,
        checkpoint: createTaskCheckpoint(
          attempt,
          prepared.map((p) => p.path),
          true,
          { rollbackAggregate: rollbackCp.aggregateChecksum, fingerprint: fp },
        ),
        updatedAt: new Date().toISOString(),
      });
    }

    // Apply prepared changes in safe topological order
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
          contentHash: fileChecksum(item.proposedContent),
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
    const plan = buildRegressionPlan(
      options.projectId,
      changedPaths,
      candidateFiles,
      options.codeGraph,
    );
    const report = await runRegressionPlan(plan, candidateFiles, {
      executeJs: options.executeJs,
      baseline: options.baselineResults,
    });
    lastRegression = report;

    if (report.ok) {
      workingFiles = candidateFiles;
      attempts.push({
        attempt,
        fingerprint: fp,
        status: "applied_and_passed",
        regressionReport: report,
      });
      if (options.taskStore) {
        await options.taskStore.put({
          ...task,
          status: "completed",
          attempt,
          leaseOwner: null,
          leaseExpiresAt: null,
          checkpoint: createTaskCheckpoint(
            attempt,
            changedPaths,
            true,
            { fingerprint: fp, passed: report.totalPassed },
          ),
          updatedAt: new Date().toISOString(),
        });
      }
      return {
        ok: true,
        finalStatus: "completed",
        taskId: task.id,
        attempts,
        finalFiles: workingFiles,
        lastRegression: report,
      };
    }

    // Failure detected -> safe reverse-order rollback + Blood checksum verification
    const rolled = rollbackFilesToCheckpoint(rollbackCp, candidateFiles);
    workingFiles = rolled.files;
    const analysis = analyzeFixFailure({ regressionReport: report });
    lastFailure = analysis;
    attempts.push({
      attempt,
      fingerprint: fp,
      status: "rolled_back",
      failure: analysis,
      regressionReport: report,
      rollbackVerified: rolled.verified,
    });
    if (options.taskStore) {
      await options.taskStore.put({
        ...task,
        status: "rolled_back",
        attempt,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: analysis.summary,
        updatedAt: new Date().toISOString(),
      });
    }
    if (!analysis.retryable || attempt > maxRetries) break;
  }

  return {
    ok: false,
    finalStatus: lastFailure?.category === "duplicate_attempt" ? "aborted" : "rolled_back",
    taskId: task.id,
    attempts,
    finalFiles: workingFiles,
    lastFailure,
    lastRegression,
  };
}
