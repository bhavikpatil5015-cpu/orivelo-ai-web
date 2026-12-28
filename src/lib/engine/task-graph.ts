/**
 * Orivelo AI — Phase 2.7.2 Dependency-Aware Agent Task Graph & Checkpoints
 *
 * Models the reliable sequential lifecycle:
 * Understand -> Plan -> Create Files -> Install Dependencies -> Execute ->
 * Test -> Debug -> Repair -> Verify -> Preview
 *
 * Provides durable execution checkpoints so interrupted/refreshed runs can
 * resume from the failed or pending operation without duplicate writes or
 * restarting the entire project from scratch.
 */

import type { UnifiedRuntimeKind } from "./runtime-router.ts";

export type AgentPhaseId =
  | "understand"
  | "plan"
  | "create_files"
  | "install_deps"
  | "execute"
  | "test"
  | "debug"
  | "repair"
  | "verify"
  | "preview";

export type TaskNodeStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface AgentTaskNode {
  id: AgentPhaseId;
  label: string;
  dependsOn: AgentPhaseId[];
  status: TaskNodeStatus;
  startedAt?: number;
  durationMs?: number;
  attempts: number;
  evidence?: string;
  error?: string;
}

export interface AgentExecutionCheckpoint {
  version: 1;
  userId: string;
  projectId: string;
  conversationId: string;
  sessionId: string;
  prompt: string;
  runtime: UnifiedRuntimeKind;
  nodes: AgentTaskNode[];
  completedFileHashes: Record<string, string>;
  pendingFiles?: string[];
  events?: import("./completion.ts").ExecutionEvent[];
  failedOperation?: {
    phase: AgentPhaseId;
    detail: string;
    at: number;
  } | null;
  commandsExecuted: number;
  iterationsUsed: number;
  createdAt: number;
  updatedAt: number;
}

const PHASE_SPEC: ReadonlyArray<{
  id: AgentPhaseId;
  label: string;
  dependsOn: AgentPhaseId[];
}> = [
  { id: "understand", label: "Understand requirements", dependsOn: [] },
  { id: "plan", label: "Plan task graph", dependsOn: ["understand"] },
  { id: "create_files", label: "Create & update files", dependsOn: ["plan"] },
  { id: "install_deps", label: "Install dependencies", dependsOn: ["create_files"] },
  { id: "execute", label: "Execute project", dependsOn: ["install_deps"] },
  { id: "test", label: "Test behavior", dependsOn: ["execute"] },
  { id: "debug", label: "Debug failures", dependsOn: ["test"] },
  { id: "repair", label: "Repair errors", dependsOn: ["debug"] },
  { id: "verify", label: "Verify output", dependsOn: ["create_files"] },
  { id: "preview", label: "Prepare live preview", dependsOn: ["verify"] },
];

export function createInitialTaskGraph(): AgentTaskNode[] {
  return PHASE_SPEC.map((spec) => ({
    id: spec.id,
    label: spec.label,
    dependsOn: [...spec.dependsOn],
    status: "pending",
    attempts: 0,
  }));
}

export function transitionTaskNode(
  nodes: AgentTaskNode[],
  id: AgentPhaseId,
  status: TaskNodeStatus,
  meta?: { evidence?: string; error?: string },
): AgentTaskNode[] {
  const now = Date.now();
  return nodes.map((node) => {
    if (node.id !== id) return node;
    const next: AgentTaskNode = {
      ...node,
      status,
      ...(status === "running"
        ? { startedAt: now, attempts: node.attempts + 1, error: undefined }
        : {}),
      ...((status === "done" || status === "failed") && node.startedAt
        ? { durationMs: Math.max(0, now - node.startedAt) }
        : {}),
      ...(meta?.evidence !== undefined ? { evidence: meta.evidence } : {}),
      ...(meta?.error !== undefined ? { error: meta.error } : {}),
    };
    return next;
  });
}

export function getNextPendingPhase(nodes: ReadonlyArray<AgentTaskNode>): AgentPhaseId | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    if (node.status === "failed") return node.id;
    if (node.status !== "pending") continue;
    const depsSatisfied = node.dependsOn.every((dep) => {
      const target = byId.get(dep);
      return target && (target.status === "done" || target.status === "skipped");
    });
    if (depsSatisfied) return node.id;
  }
  return null;
}

export function hashContentFast(content: string): string {
  let h = 2166136261;
  for (let i = 0; i < content.length; i++) {
    h ^= content.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${content.length}_${(h >>> 0).toString(16)}`;
}

function checkpointStorageKey(userId: string, projectId: string): string {
  return `orivelo:agent-checkpoint:v1:${userId}:${projectId}`;
}

export function saveAgentCheckpoint(checkpoint: AgentExecutionCheckpoint): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const payload: AgentExecutionCheckpoint = {
      ...checkpoint,
      updatedAt: Date.now(),
    };
    localStorage.setItem(
      checkpointStorageKey(checkpoint.userId, checkpoint.projectId),
      JSON.stringify(payload),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadAgentCheckpoint(
  userId: string,
  projectId: string,
): AgentExecutionCheckpoint | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(checkpointStorageKey(userId, projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AgentExecutionCheckpoint>;
    if (
      parsed.version !== 1 ||
      parsed.userId !== userId ||
      parsed.projectId !== projectId ||
      !Array.isArray(parsed.nodes)
    ) {
      return null;
    }
    return parsed as AgentExecutionCheckpoint;
  } catch {
    return null;
  }
}

export function clearAgentCheckpoint(userId: string, projectId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(checkpointStorageKey(userId, projectId));
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Checks HTML linked pages, CSS/JS relative assets, and JS/TS relative imports
 * against the current project file map to catch broken references before verification.
 */
export function detectMissingProjectReferences(
  files: ReadonlyMap<string, string>,
): Array<{ from: string; target: string; kind: "html-page" | "html-asset" | "js-import" }> {
  const missing: Array<{ from: string; target: string; kind: "html-page" | "html-asset" | "js-import" }> = [];
  const seen = new Set<string>();

  const resolveRel = (from: string, raw: string): string | null => {
    const clean = raw.split(/[?#]/)[0]?.trim();
    if (!clean || /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(clean)) return null;
    const baseDir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
    const combined = clean.startsWith("/") ? clean.slice(1) : baseDir + clean;
    const parts: string[] = [];
    for (const part of combined.replace(/\\/g, "/").split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return parts.join("/") || null;
  };

  const hasWithExtensions = (target: string): boolean => {
    if (files.has(target)) return true;
    const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", "/index.ts", "/index.tsx", "/index.js"];
    return exts.some((ext) => files.has(target + ext));
  };

  const pushMissing = (
    from: string,
    target: string,
    kind: "html-page" | "html-asset" | "js-import",
  ) => {
    const key = `${from}|${target}|${kind}`;
    if (!seen.has(key)) {
      seen.add(key);
      missing.push({ from, target, kind });
    }
  };

  for (const [path, content] of files.entries()) {
    if (/\.html$/i.test(path)) {
      const hrefRe = /\bhref\s*=\s*["']([^"']+)["']/gi;
      let m: RegExpExecArray | null;
      while ((m = hrefRe.exec(content)) !== null) {
        const target = resolveRel(path, m[1]);
        if (!target) continue;
        if (target.endsWith(".html") && !files.has(target)) {
          pushMissing(path, target, "html-page");
        } else if (target.endsWith(".css") && !files.has(target)) {
          pushMissing(path, target, "html-asset");
        }
      }
      const srcRe = /\bsrc\s*=\s*["']([^"']+)["']/gi;
      while ((m = srcRe.exec(content)) !== null) {
        const target = resolveRel(path, m[1]);
        if (!target) continue;
        if (!files.has(target)) {
          pushMissing(path, target, "html-asset");
        }
      }
    } else if (/\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(path)) {
      const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
      let m: RegExpExecArray | null;
      while ((m = importRe.exec(content)) !== null) {
        const spec = m[1] || m[2];
        const target = resolveRel(path, spec);
        if (target && !hasWithExtensions(target)) {
          pushMissing(path, target, "js-import");
        }
      }
    }
  }

  return missing;
}

