/**
 * Orivelo AI — Unified Coding Agent Orchestration Controller (Phase 1 & Phase 2)
 *
 * Single pure, zero-side-effect orchestration state machine & evidence engine:
 *   understand -> plan -> inspect -> execute -> observe -> diagnose -> repair -> verify -> complete
 *
 * Terminal states ONLY:
 *   "completed" | "blocked" | "cancelled" | "awaiting_approval"
 *
 * Guarantees:
 * - Deterministic argument & scope validation (cross-project isolation, sensitive files,
 *   missing `edit_file.content`, duplicate `create_project` guard)
 * - Idempotency keys per operation so retries/resumes never repeat completed mutations
 * - Bounded retries, duplicate-call loop detection, and structured error feedback
 * - Structured evidence log for every tool call (status, project, files, old/new revision,
 *   persistence confirmation, sanitized output, test results, errors)
 * - Success summaries derived strictly from verified evidence, NEVER from model prose
 * - SHA-256 verified checkpoints for safe resume after disconnect, refresh, or timeout
 * - Manual-edit conflict detection so user edits are never silently overwritten
 */

import { bloodFnv1a32, bloodRedactScan } from "../blood/runtime.ts";
import {
  computeCheckpointSha256,
  verifyCheckpointSha256,
} from "./crypto-integrity.ts";
import type { EditorEvent } from "./events.ts";
import { isSensitiveFilePath } from "./patch-engine.ts";
import type { EditorFileEntry, EditorToolExecutionResult } from "./types.ts";

export type AgentLifecyclePhase =
  | "understand"
  | "plan"
  | "inspect"
  | "execute"
  | "observe"
  | "diagnose"
  | "repair"
  | "verify"
  | "complete";

export type AgentTerminalStatus =
  | "completed"
  | "blocked"
  | "cancelled"
  | "awaiting_approval";

export type EvidenceStatus =
  | "verified"
  | "failed"
  | "blocked"
  | "awaiting_approval"
  | "unverified"
  | "skipped";

export type PersistenceStatus = "cloud" | "local" | "none" | "unverified";

export interface ToolTestResults {
  executionMode: "executed" | "static-preflight-only" | "unsupported";
  compilerExecuted: boolean;
  runtime?: string;
  passed: number;
  failed: number;
  exitCode?: number;
}

export interface ToolCallEvidenceEntry {
  id: string;
  idempotencyKey: string;
  step: number;
  phase: AgentLifecyclePhase;
  tool: string;
  status: EvidenceStatus;
  projectId: string | null;
  files: string[];
  oldRevision?: number | null;
  newRevision?: number | null;
  persistence: PersistenceStatus;
  output?: string;
  testResults?: ToolTestResults;
  error?: string;
  durationMs?: number;
  timestamp: string;
}

export interface AgentRunState {
  runId: string;
  userId: string;
  conversationId?: string;
  promptId?: string;
  projectId: string | null;
  createdProjectId: string | null;
  allowProjectCreation: boolean;
  prompt: string;
  phase: AgentLifecyclePhase;
  terminalStatus: AgentTerminalStatus | null;
  terminalReason: string | null;
  step: number;
  maxSteps: number;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  validationRetries: number;
  maxValidationRetries: number;
  seenSignatures: string[];
  completedIdempotencyKeys: string[];
  evidence: ToolCallEvidenceEntry[];
  baseRevisions: Record<string, { revision: number; contentHash: string }>;
  pendingEvents: EditorEvent[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentRunCheckpoint {
  version: 1;
  runId: string;
  userId: string;
  projectId: string | null;
  stepIndex: number;
  completedStepIds: string[];
  hasMutations: boolean;
  sha256: string;
  state: AgentRunState;
  recordedAt: string;
}

const VALID_TRANSITIONS: Readonly<
  Record<AgentLifecyclePhase, ReadonlySet<AgentLifecyclePhase>>
> = {
  understand: new Set(["plan", "inspect", "execute", "complete"]),
  plan: new Set(["inspect", "execute", "complete"]),
  inspect: new Set(["plan", "execute", "diagnose", "verify", "complete"]),
  execute: new Set(["observe", "verify", "diagnose", "complete"]),
  observe: new Set(["diagnose", "repair", "execute", "verify", "complete"]),
  diagnose: new Set(["repair", "inspect", "execute", "verify", "complete"]),
  repair: new Set(["execute", "observe", "verify", "diagnose", "complete"]),
  verify: new Set(["diagnose", "repair", "execute", "complete"]),
  complete: new Set(["complete"]),
};

const SECRET_VALUE_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{8,}|tvly-[a-zA-Z0-9_-]{8,}|sb_secret_[a-zA-Z0-9_-]{8,}|sb_publishable_[a-zA-Z0-9_-]{8,}|eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{4,}\.[a-zA-Z0-9_-]{4,})\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KV_SECRET_RE = /((?:token|api_?key|secret|password|authorization)\s*[=:]\s*)([^\s&;,"']{6,})/gi;

export function sanitizeLogText(raw: string | undefined, maxLen = 600): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw;
  if (bloodRedactScan(cleaned) !== 0 || /password|api_?key|authorization/i.test(cleaned)) {
    cleaned = cleaned
      .replace(SECRET_VALUE_RE, "[REDACTED]")
      .replace(BEARER_RE, "$1[REDACTED]")
      .replace(KV_SECRET_RE, "$1[REDACTED]");
  }
  return cleaned.slice(0, maxLen);
}

/**
 * Infers whether the user explicitly asked to create a new/separate project.
 * Prevents the model from silently spawning duplicate projects on bug-fix or edit requests.
 */
export function promptAllowsNewProject(prompt: string, hasActiveProject: boolean): boolean {
  if (!hasActiveProject) return true;
  return /\b(?:create|new|start|scaffold|build|make|initialize|init)\s+(?:a\s+|an\s+|another\s+|separate\s+|brand[\s-]new\s+)?(?:new\s+|separate\s+)?(?:[a-z0-9.+-]+\s+){0,2}?(?:project|app|application|website|webpage|web\s+app|repo(?:sitory)?|starter)\b/i.test(
    prompt,
  );
}

export function createAgentRunState(input: {
  runId: string;
  userId: string;
  conversationId?: string;
  promptId?: string;
  projectId?: string | null;
  prompt: string;
  maxSteps?: number;
  maxConsecutiveFailures?: number;
  maxValidationRetries?: number;
  allowProjectCreation?: boolean;
  baseRevisions?: Record<string, { revision: number; contentHash: string }>;
}): AgentRunState {
  const now = new Date().toISOString();
  const projectId = input.projectId ?? null;
  return {
    runId: input.runId,
    userId: input.userId,
    conversationId: input.conversationId,
    promptId: input.promptId,
    projectId,
    createdProjectId: null,
    allowProjectCreation:
      input.allowProjectCreation ?? promptAllowsNewProject(input.prompt, Boolean(projectId)),
    prompt: input.prompt,
    phase: "understand",
    terminalStatus: null,
    terminalReason: null,
    step: 0,
    maxSteps: Math.max(1, Math.min(10, input.maxSteps ?? 6)),
    consecutiveFailures: 0,
    maxConsecutiveFailures: Math.max(1, Math.min(5, input.maxConsecutiveFailures ?? 3)),
    validationRetries: 0,
    maxValidationRetries: Math.max(0, Math.min(3, input.maxValidationRetries ?? 2)),
    seenSignatures: [],
    completedIdempotencyKeys: [],
    evidence: [],
    baseRevisions: input.baseRevisions ? { ...input.baseRevisions } : {},
    pendingEvents: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function transitionAgentPhase(
  state: AgentRunState,
  nextPhase: AgentLifecyclePhase,
): AgentRunState {
  if (state.phase === nextPhase) return state;
  const allowed = VALID_TRANSITIONS[state.phase];
  if (!allowed?.has(nextPhase)) {
    // Never silently jump out of terminal `complete` state.
    if (state.phase === "complete") return state;
  }
  return {
    ...state,
    phase: nextPhase,
    updatedAt: new Date().toISOString(),
  };
}

export function computeOperationIdempotencyKey(
  runId: string,
  event: EditorEvent,
): string {
  const canonical = JSON.stringify(event, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        if (k === "summary" || k === "status") continue;
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
  return `${runId}:${event.type}:${bloodFnv1a32(canonical).toString(16).padStart(8, "0")}`;
}

export function computeCallSignature(event: EditorEvent): string {
  const canonical = JSON.stringify(event, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        if (k === "summary" || k === "status") continue;
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
  return `${event.type}:${bloodFnv1a32(canonical).toString(16).padStart(8, "0")}`;
}

export interface ToolValidationDecision {
  ok: boolean;
  code?:
    | "cross_project_blocked"
    | "duplicate_project_blocked"
    | "duplicate_call"
    | "already_completed"
    | "missing_content"
    | "requires_approval"
    | "no_project"
    | "invalid_argument";
  reason?: string;
}

const READ_OR_VERIFY_TOOLS: ReadonlySet<string> = new Set([
  "list_files",
  "search_files",
  "read_file",
  "run_file",
  "run_tests",
]);

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "create_project",
  "create_file",
  "edit_file",
  "rename_file",
  "delete_file",
  "save_file",
  "propose_edits",
]);

/**
 * Deterministic scope, safety, idempotency, and argument validation BEFORE executing any tool.
 */
export function validateToolCallForRun(
  state: AgentRunState,
  event: EditorEvent,
): ToolValidationDecision {
  // 1. Cross-project isolation check on EVERY event carrying a projectId
  if ("projectId" in event && event.projectId && state.projectId) {
    if (event.type !== "open_project" && event.projectId !== state.projectId) {
      return {
        ok: false,
        code: "cross_project_blocked",
        reason: `Cross-project operation blocked: active project is "${state.projectId}", tool targeted "${event.projectId}".`,
      };
    }
  }

  // 2. Duplicate project creation prevention
  if (event.type === "create_project") {
    if (state.createdProjectId) {
      return {
        ok: false,
        code: "duplicate_project_blocked",
        reason: `A project ("${state.createdProjectId}") was already created in this run. Reuse it instead of creating a duplicate project.`,
      };
    }
    if (state.projectId && !state.allowProjectCreation) {
      return {
        ok: false,
        code: "duplicate_project_blocked",
        reason: `An active project ("${state.projectId}") is already open and the request did not ask to create a new project. Modify the existing project instead.`,
      };
    }
  }

  // 3. Require project context for file/test/run operations
  if (
    !state.projectId &&
    event.type !== "create_project" &&
    event.type !== "open_project" &&
    event.type !== "navigate_panel"
  ) {
    return {
      ok: false,
      code: "no_project",
      reason: `Cannot execute "${event.type}" without an open project. Call create_project or open_project first.`,
    };
  }

  // 4. Reject executable `edit_file` missing `content` so files can never be wiped to ""
  if (event.type === "edit_file" && typeof event.content !== "string") {
    return {
      ok: false,
      code: "missing_content",
      reason: `edit_file for "${event.path}" is missing required "content" string.`,
    };
  }

  // 5. Reject destructive/sensitive actions from running automatically (pause for approval)
  if (event.type === "delete_file") {
    return {
      ok: false,
      code: "requires_approval",
      reason: `Deleting "${event.path}" requires explicit user approval in Diff Review.`,
    };
  }
  if (
    (event.type === "create_file" ||
      event.type === "edit_file" ||
      event.type === "read_file" ||
      event.type === "open_file" ||
      event.type === "save_file") &&
    event.path &&
    isSensitiveFilePath(event.path)
  ) {
    return {
      ok: false,
      code: "requires_approval",
      reason: `Sensitive file "${event.path}" requires explicit user approval.`,
    };
  }
  if (
    event.type === "rename_file" &&
    (isSensitiveFilePath(event.oldPath) || isSensitiveFilePath(event.newPath))
  ) {
    return {
      ok: false,
      code: "requires_approval",
      reason: `Renaming sensitive path "${event.oldPath}" -> "${event.newPath}" requires explicit user approval.`,
    };
  }

  // 6. Idempotent replay check: never treat an already-completed operation as a failure.
  const idempKey = computeOperationIdempotencyKey(state.runId, event);
  if (state.completedIdempotencyKeys.includes(idempKey) && MUTATING_TOOLS.has(event.type)) {
    return {
      ok: false,
      code: "already_completed",
      reason: `Operation (${event.type}) already completed in this run; skipping duplicate execution.`,
    };
  }

  // 7. Loop detection via deterministic Blood FNV-1a signature
  const sig = computeCallSignature(event);
  if (state.seenSignatures.includes(sig)) {
    return {
      ok: false,
      code: "duplicate_call",
      reason: `Duplicate tool call blocked (${event.type}). Try a different approach or conclude with verified results.`,
    };
  }

  return { ok: true };
}

/**
 * Checks whether any target file has been manually edited since this run started
 * (dirty flag, changed revision, or changed content hash). Never silently overwrites!
 */
export function detectManualEditConflicts(
  state: AgentRunState,
  currentFiles: ReadonlyArray<Pick<EditorFileEntry, "projectId" | "path" | "revision" | "contentHash" | "dirty">>,
  targetPaths: ReadonlyArray<string>,
): string[] {
  if (!state.projectId) return [];
  const conflicts: string[] = [];
  for (const target of targetPaths) {
    const file = currentFiles.find(
      (f) => f.projectId === state.projectId && f.path === target,
    );
    if (!file) continue;
    if (file.dirty) {
      conflicts.push(`"${target}" has unsaved manual edits in the editor.`);
      continue;
    }
    const base = state.baseRevisions[target];
    if (base) {
      if (file.revision !== base.revision || (base.contentHash && file.contentHash !== base.contentHash)) {
        conflicts.push(
          `"${target}" was modified manually since this task started (base r${base.revision}, current r${file.revision}).`,
        );
      }
    }
  }
  return conflicts;
}

export function recordToolEvidence(
  state: AgentRunState,
  entry: Omit<ToolCallEvidenceEntry, "timestamp"> & { timestamp?: string },
): AgentRunState {
  const sanitized: ToolCallEvidenceEntry = {
    ...entry,
    output: sanitizeLogText(entry.output),
    error: sanitizeLogText(entry.error, 400),
    timestamp: entry.timestamp ?? new Date().toISOString(),
  };
  const nextCompleted =
    sanitized.status === "verified" &&
    !state.completedIdempotencyKeys.includes(sanitized.idempotencyKey)
      ? [...state.completedIdempotencyKeys, sanitized.idempotencyKey]
      : state.completedIdempotencyKeys;
  const nextProjectId =
    sanitized.status === "verified" &&
    (sanitized.tool === "create_project" || sanitized.tool === "open_project") &&
    sanitized.projectId
      ? sanitized.projectId
      : state.projectId;
  const nextCreatedProjectId =
    sanitized.status === "verified" &&
    sanitized.tool === "create_project" &&
    sanitized.projectId
      ? sanitized.projectId
      : state.createdProjectId;
  const nextBaseRevisions = { ...state.baseRevisions };
  if (sanitized.status === "verified" && MUTATING_TOOLS.has(sanitized.tool)) {
    for (const fp of sanitized.files) {
      if (!fp) continue;
      if (sanitized.files.length === 1 && typeof sanitized.newRevision === "number") {
        // Clear stale pre-edit contentHash so checkpoint resume never flags the AI's own edit
        // as a manual user conflict (dirty flag or a later revision bump still catches manual edits).
        nextBaseRevisions[fp] = {
          revision: sanitized.newRevision,
          contentHash: "",
        };
      } else if (nextBaseRevisions[fp]) {
        // Multi-file mutations (e.g. propose_edits): drop stale baseline for touched files
        // until the next run snapshot records their exact post-edit revision & hash.
        delete nextBaseRevisions[fp];
      }
    }
  }
  // After a verified mutation succeeds, allow read/verify tools (e.g. run_tests, run_file,
  // read_file) to re-run against the updated files instead of being blocked as duplicates.
  const nextSeenSignatures =
    sanitized.status === "verified" &&
    MUTATING_TOOLS.has(sanitized.tool) &&
    sanitized.tool !== "create_project"
      ? state.seenSignatures.filter((sig) => {
          const toolName = sig.slice(0, sig.indexOf(":"));
          return !READ_OR_VERIFY_TOOLS.has(toolName);
        })
      : state.seenSignatures;
  const consecutiveFailures =
    sanitized.status === "failed" || sanitized.status === "blocked"
      ? state.consecutiveFailures + 1
      : sanitized.status === "verified"
        ? 0
        : state.consecutiveFailures;

  return {
    ...state,
    projectId: nextProjectId,
    createdProjectId: nextCreatedProjectId,
    baseRevisions: nextBaseRevisions,
    seenSignatures: nextSeenSignatures,
    completedIdempotencyKeys: nextCompleted,
    evidence: [...state.evidence, sanitized].slice(-120),
    consecutiveFailures,
    updatedAt: sanitized.timestamp,
  };
}

export function evidenceFromToolResult(
  state: AgentRunState,
  event: EditorEvent,
  result: EditorToolExecutionResult,
  options?: {
    idempotencyKey?: string;
    oldRevision?: number | null;
    durationMs?: number;
  },
): Omit<ToolCallEvidenceEntry, "timestamp"> {
  const files = result.paths?.length
    ? result.paths
    : result.path
      ? [result.path]
      : event.type === "rename_file"
        ? [event.oldPath, event.newPath]
        : "path" in event && typeof event.path === "string"
          ? [event.path]
          : [];
  const isMutating =
    result.tool === "create_project" ||
    result.tool === "create_file" ||
    result.tool === "edit_file" ||
    result.tool === "rename_file" ||
    result.tool === "delete_file" ||
    result.tool === "save_file" ||
    result.tool === "propose_edits";

  let status: EvidenceStatus;
  if (result.requiresApproval) status = "awaiting_approval";
  else if (!result.ok) status = "failed";
  else if (result.executionMode === "static-preflight-only" || result.executionMode === "unsupported") {
    status = "unverified";
  } else if (isMutating && !result.syncMode) {
    status = "unverified";
  } else {
    status = "verified";
  }

  const persistence: PersistenceStatus = !isMutating
    ? "none"
    : result.syncMode === "cloud"
      ? "cloud"
      : result.syncMode === "local"
        ? "local"
        : "unverified";

  const testResults: ToolTestResults | undefined =
    result.tool === "run_file" || result.tool === "run_tests"
      ? {
          executionMode: result.executionMode ?? "unsupported",
          compilerExecuted: Boolean(result.compilerExecuted),
          passed: result.testsPassed ?? 0,
          failed: result.testsFailed ?? 0,
        }
      : undefined;

  return {
    id: result.id,
    idempotencyKey: options?.idempotencyKey ?? computeOperationIdempotencyKey(state.runId, event),
    step: state.step,
    phase: state.phase,
    tool: result.tool,
    status,
    projectId: result.projectId ?? state.projectId,
    files,
    oldRevision: options?.oldRevision ?? null,
    newRevision: typeof result.revision === "number" ? result.revision : null,
    persistence,
    output: result.summary,
    ...(testResults ? { testResults } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(typeof options?.durationMs === "number" ? { durationMs: options.durationMs } : {}),
  };
}

export function finalizeAgentRun(
  state: AgentRunState,
  status: AgentTerminalStatus,
  reason?: string,
): AgentRunState {
  return {
    ...state,
    phase: "complete",
    terminalStatus: status,
    terminalReason: reason ? sanitizeLogText(reason, 400) ?? null : null,
    updatedAt: new Date().toISOString(),
  };
}

export function hasConfirmedMutations(state: AgentRunState): boolean {
  return state.evidence.some(
    (e) =>
      e.status === "verified" &&
      (e.persistence === "cloud" || e.persistence === "local") &&
      (e.tool === "create_project" ||
        e.tool === "create_file" ||
        e.tool === "edit_file" ||
        e.tool === "rename_file" ||
        e.tool === "save_file" ||
        e.tool === "propose_edits"),
  );
}

export function hasConfirmedExecutedTests(state: AgentRunState): boolean {
  return state.evidence.some(
    (e) =>
      e.testResults?.executionMode === "executed" &&
      e.testResults.compilerExecuted &&
      e.status === "verified",
  );
}

/**
 * Generates an honest, deterministic summary strictly from verified evidence records.
 * Never trusts or fabricates claims from unverified model prose.
 */
export function buildEvidenceSummary(state: AgentRunState): string {
  const status = state.terminalStatus ?? "blocked";
  const createdProjects = state.evidence.filter(
    (e) => e.tool === "create_project" && e.status === "verified",
  );
  const savedFiles = new Map<string, ToolCallEvidenceEntry>();
  for (const e of state.evidence) {
    if (
      e.status === "verified" &&
      (e.persistence === "cloud" || e.persistence === "local") &&
      e.tool !== "create_project"
    ) {
      for (const f of e.files) savedFiles.set(f, e);
    }
  }
  const executedTests = state.evidence.filter(
    (e) => e.tool === "run_tests" && e.testResults?.executionMode === "executed",
  );
  const executedFiles = state.evidence.filter(
    (e) => e.tool === "run_file" && e.testResults?.executionMode === "executed",
  );
  const staticOnly = state.evidence.filter(
    (e) => e.testResults?.executionMode === "static-preflight-only",
  );
  const unsupported = state.evidence.filter(
    (e) => e.testResults?.executionMode === "unsupported",
  );
  const failed = state.evidence.filter(
    (e) => e.status === "failed" || e.status === "blocked",
  );
  const pendingApproval = state.evidence.filter(
    (e) => e.status === "awaiting_approval",
  );
  const unverified = state.evidence.filter(
    (e) =>
      e.status === "unverified" &&
      e.testResults?.executionMode !== "static-preflight-only" &&
      e.testResults?.executionMode !== "unsupported",
  );

  const lines: string[] = [];
  const labelMap: Record<AgentTerminalStatus, string> = {
    completed: "Completed",
    blocked: "Blocked",
    cancelled: "Cancelled",
    awaiting_approval: "Awaiting approval",
  };
  lines.push(`**Status:** ${labelMap[status]}${state.terminalReason ? ` — ${state.terminalReason}` : ""}`);

  if (createdProjects.length > 0) {
    lines.push(
      `- **Project created:** ${createdProjects.map((c) => `${c.output ?? c.projectId} (${c.persistence})`).join("; ")}`,
    );
  }
  if (savedFiles.size > 0) {
    const fileItems = Array.from(savedFiles.entries()).map(
      ([path, entry]) =>
        `\`${path}\` (${entry.persistence}${entry.newRevision ? ` r${entry.newRevision}` : ""})`,
    );
    lines.push(`- **Saved files (${fileItems.length}):** ${fileItems.slice(0, 16).join(", ")}${fileItems.length > 16 ? ", …" : ""}`);
  }
  if (executedTests.length > 0) {
    const last = executedTests.at(-1)!;
    lines.push(
      `- **Tests executed:** ${last.testResults!.passed} passed, ${last.testResults!.failed} failed (${last.status})`,
    );
  }
  if (executedFiles.length > 0) {
    const last = executedFiles.at(-1)!;
    lines.push(
      `- **Runtime execution:** \`${last.files[0] ?? "file"}\` (${last.status})`,
    );
  }
  if (staticOnly.length > 0) {
    lines.push(
      `- **Static preflight only (compiler NOT executed):** ${staticOnly.map((e) => `\`${e.files[0] ?? e.tool}\``).join(", ")}`,
    );
  }
  if (unsupported.length > 0) {
    lines.push(
      `- **Unverified / unsupported runtime:** ${unsupported.map((e) => `\`${e.files[0] ?? e.tool}\``).join(", ")}`,
    );
  }
  if (unverified.length > 0) {
    lines.push(
      `- **Unverified operations (${unverified.length}):** ${unverified.map((e) => `${e.tool}${e.files[0] ? ` (${e.files[0]})` : ""}`).join(", ")}`,
    );
  }
  if (pendingApproval.length > 0) {
    lines.push(
      `- **Awaiting your approval (${pendingApproval.length}):** ${pendingApproval.map((e) => `${e.tool}${e.files[0] ? ` \`${e.files[0]}\`` : ""}`).join(", ")} — review in the **Diff Review** panel.`,
    );
  }
  if (failed.length > 0) {
    lines.push(
      `- **Failed / blocked (${failed.length}):** ${failed.slice(0, 6).map((e) => `${e.tool}${e.files[0] ? ` \`${e.files[0]}\`` : ""}${e.error ? ` (${e.error.slice(0, 120)})` : ""}`).join("; ")}`,
    );
  }
  return lines.join("\n");
}

function checkpointPayload(state: AgentRunState): Record<string, unknown> {
  return {
    runId: state.runId,
    userId: state.userId,
    conversationId: state.conversationId ?? null,
    promptId: state.promptId ?? null,
    projectId: state.projectId,
    phase: state.phase,
    terminalStatus: state.terminalStatus,
    seenSignatures: state.seenSignatures,
    evidence: state.evidence,
    pendingEvents: state.pendingEvents,
    baseRevisions: state.baseRevisions,
  };
}

/**
 * Detects when model prose contradicts verified execution/mutation evidence
 * (e.g. claiming tests passed or fixes succeeded despite failures/unverified/static-only runs).
 */
export function detectProseEvidenceContradiction(
  prose: string,
  state: AgentRunState,
): string | null {
  if (!prose.trim() || state.evidence.length === 0) return null;
  const hasFailures = state.evidence.some(
    (e) => e.status === "failed" || e.status === "blocked" || e.status === "skipped",
  );
  const hasUnverifiedOrStatic = state.evidence.some(
    (e) =>
      e.status === "unverified" ||
      e.testResults?.executionMode === "static-preflight-only" ||
      e.testResults?.executionMode === "unsupported",
  );
  const hasPendingApproval = state.evidence.some(
    (e) => e.status === "awaiting_approval",
  );
  const hasExecutedPassingTest = state.evidence.some(
    (e) =>
      e.status === "verified" &&
      e.testResults?.executionMode === "executed" &&
      e.testResults.compilerExecuted &&
      e.testResults.failed === 0,
  );

  const claimsAllTestsPassed =
    /\b(?:all\s+)?(?:tests?|checks?)\s+(?:have\s+)?(?:all\s+)?passed\b|\btests?\s+succeeded\b/i.test(prose);
  const claimsRepairedOrComplete =
    /\b(?:successfully\s+(?:fixed|repaired|updated|created|saved|completed)|everything\s+is\s+(?:fixed|working|ready)|all\s+changes\s+(?:were|are)\s+(?:applied|saved))\b/i.test(prose);

  if (claimsAllTestsPassed && (!hasExecutedPassingTest || hasFailures)) {
    return "Note: Unverified claim corrected — no clean executed test run confirmed all tests passed.";
  }
  if (claimsRepairedOrComplete && (hasFailures || hasPendingApproval || hasUnverifiedOrStatic)) {
    return "Note: Unverified claim corrected — review the verified status summary above for failed, pending, or unverified operations.";
  }
  return null;
}

/**
 * Determines whether a restored checkpoint may safely be resumed.
 * Explicitly cancelled and completed runs MUST NEVER auto-resume.
 */
export function canResumeCheckpoint(
  checkpoint: AgentRunCheckpoint,
  expectedUserId: string,
): { resumable: boolean; reason?: string } {
  if (!checkpoint?.state || checkpoint.userId !== expectedUserId) {
    return { resumable: false, reason: "Checkpoint does not belong to the authenticated user." };
  }
  if (checkpoint.state.terminalStatus === "cancelled") {
    return { resumable: false, reason: "Cancelled tasks are never automatically resumed." };
  }
  if (checkpoint.state.terminalStatus === "completed") {
    return { resumable: false, reason: "Task is already completed." };
  }
  return { resumable: true };
}

const RUN_LOCK_TTL_MS = 90_000;

export function agentRunLockKey(userId: string, conversationId: string): string {
  return `orivelo:${userId}:agent-lock:${conversationId}`;
}

/**
 * Cross-tab lease guard backed by localStorage so concurrent browser tabs never
 * execute or resume the exact same checkpoint simultaneously.
 */
export function acquireAgentRunLock(
  userId: string,
  conversationId: string,
  tabId: string,
  nowMs = Date.now(),
): boolean {
  if (typeof localStorage === "undefined") return true;
  const key = agentRunLockKey(userId, conversationId);
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number };
      if (
        parsed.tabId &&
        parsed.tabId !== tabId &&
        typeof parsed.expiresAt === "number" &&
        parsed.expiresAt > nowMs
      ) {
        return false;
      }
    }
    localStorage.setItem(
      key,
      JSON.stringify({ tabId, expiresAt: nowMs + RUN_LOCK_TTL_MS }),
    );
    return true;
  } catch {
    return true;
  }
}

export function releaseAgentRunLock(
  userId: string,
  conversationId: string,
  tabId: string,
): void {
  if (typeof localStorage === "undefined") return;
  const key = agentRunLockKey(userId, conversationId);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { tabId?: string };
    if (!parsed.tabId || parsed.tabId === tabId) {
      localStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

export function isAgentRunLockedByOtherTab(
  userId: string,
  conversationId: string,
  tabId: string,
  nowMs = Date.now(),
): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(agentRunLockKey(userId, conversationId));
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number };
    return Boolean(
      parsed.tabId &&
      parsed.tabId !== tabId &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > nowMs,
    );
  } catch {
    return false;
  }
}

export async function createRunCheckpoint(
  state: AgentRunState,
): Promise<AgentRunCheckpoint> {
  const hasMutations = hasConfirmedMutations(state);
  const sha256 = await computeCheckpointSha256(
    state.step,
    state.completedIdempotencyKeys,
    hasMutations,
    checkpointPayload(state),
  );
  return {
    version: 1,
    runId: state.runId,
    userId: state.userId,
    projectId: state.projectId,
    stepIndex: state.step,
    completedStepIds: [...state.completedIdempotencyKeys],
    hasMutations,
    sha256,
    state: structuredClone(state),
    recordedAt: new Date().toISOString(),
  };
}

export async function restoreRunCheckpoint(
  checkpoint: AgentRunCheckpoint,
): Promise<{ ok: true; state: AgentRunState } | { ok: false; reason: string }> {
  if (!checkpoint || checkpoint.version !== 1 || !checkpoint.state) {
    return { ok: false, reason: "Invalid checkpoint format." };
  }
  const valid = await verifyCheckpointSha256(
    checkpoint.sha256,
    checkpoint.stepIndex,
    checkpoint.completedStepIds,
    checkpoint.hasMutations,
    checkpointPayload(checkpoint.state),
  );
  if (!valid) {
    return { ok: false, reason: "Checkpoint SHA-256 integrity mismatch." };
  }
  return { ok: true, state: structuredClone(checkpoint.state) };
}
