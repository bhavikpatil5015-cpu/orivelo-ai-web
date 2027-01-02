/**
 * Orivelo AI — Universal Tool Engine Shared Contracts
 *
 * Model-agnostic types for dynamic tool registration, discovery, structured
 * schemas, dependency-aware execution, permissions, approvals, and audit trails.
 */

export type ToolSource = "builtin" | "mcp" | "plugin";

export type ToolCapabilityTag =
  | "read"
  | "write"
  | "delete"
  | "execute"
  | "payment"
  | "network"
  | "browser"
  | "analysis"
  | "file"
  | "memory"
  | "document"
  | "external";

export type ToolRiskLevel = "low" | "medium" | "high" | "critical";

export type ToolPermissionPolicy = "allow" | "ask" | "deny";

export type AgentLifecycleState =
  | "understanding"
  | "planning"
  | "selecting_tools"
  | "executing"
  | "awaiting_approval"
  | "verifying"
  | "replanning"
  | "completed"
  | "blocked"
  | "failed"
  | "cancelled";

export interface JsonSchemaObject {
  type: "object";
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolDescriptor {
  name: string;
  title: string;
  description: string;
  source: ToolSource;
  sourceId?: string;
  capabilities: ToolCapabilityTag[];
  riskLevel: ToolRiskLevel;
  defaultPermission: ToolPermissionPolicy;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
  idempotent: boolean;
  timeoutMs: number;
  maxRetries: number;
  available: boolean;
  unavailableReason?: string;
  /** True only when the tool genuinely executes external side effects or code. */
  executesCode?: boolean;
}

export interface ToolCallRequest {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  dependsOn?: string[];
  idempotencyKey?: string;
  reason?: string;
}

export type ToolResultStatus =
  | "ok"
  | "error"
  | "timeout"
  | "cancelled"
  | "denied"
  | "approval_required"
  | "unavailable"
  | "invalid_input"
  | "invalid_output"
  | "budget_exceeded";

export interface ToolPendingApproval {
  approvalId: string;
  toolName: string;
  source: ToolSource;
  sourceId?: string;
  riskLevel: ToolRiskLevel;
  reason: string;
  argsPreview: Record<string, unknown>;
  expiresAt: string;
}

export interface ToolExecutionEvidence {
  callId: string;
  toolName: string;
  source: ToolSource;
  sourceId?: string;
  status: ToolResultStatus;
  durationMs: number;
  attempts: number;
  inputDigest: string;
  outputDigest: string;
  summary: string;
  verified: boolean;
  executesCode: boolean;
  errorCode?: string;
  timestamp: string;
}

export interface ToolExecutionResult {
  callId: string;
  toolName: string;
  status: ToolResultStatus;
  data?: unknown;
  /** Fenced, untrusted textual representation safe for model context. */
  fencedText?: string;
  error?: string;
  errorCode?: string;
  retryable: boolean;
  durationMs: number;
  attempts: number;
  cached?: boolean;
  auditFailed?: boolean;
  pendingApproval?: ToolPendingApproval;
  evidence: ToolExecutionEvidence;
}

export interface AgentPlanStep {
  id: string;
  title: string;
  toolName?: string;
  dependsOn?: string[];
  status:
    | "pending"
    | "running"
    | "awaiting_approval"
    | "completed"
    | "failed"
    | "skipped"
    | "blocked";
  verificationNote?: string;
  durationMs?: number;
}

export interface AgentTaskEventPayload {
  lifecycle: AgentLifecycleState;
  stage: string;
  plan?: AgentPlanStep[];
  toolCall?: {
    callId: string;
    toolName: string;
    source: ToolSource;
    status: ToolResultStatus | "started";
    durationMs?: number;
    summary?: string;
  };
  pendingApproval?: ToolPendingApproval;
  replanReason?: string;
  evidenceCount?: number;
  executedCode?: false;
}
