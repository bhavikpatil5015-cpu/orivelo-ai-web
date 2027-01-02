/**
 * Orivelo AI — Centralized Security Policy Registry
 *
 * Single machine-readable register mapping every enforced runtime control to
 * its implementation site, evidence source, and automated test file(s).
 * CI tests verify that every `enforced` row cites test files that actually exist.
 */

export type PolicyMode = "block" | "verify" | "approve" | "limit" | "override";
export type PolicyStatus = "enforced" | "proposed";

export interface SecurityPolicyRow {
  id: string;
  name: string;
  mode: PolicyMode;
  enforcedAt: string;
  implementation: string;
  evidence: string;
  tests: readonly string[];
  status: PolicyStatus;
}

export const SECURITY_POLICIES: readonly SecurityPolicyRow[] = [
  {
    id: "SG-1",
    name: "Pre-LLM safety gate blocks credential exfiltration, injection overrides, and approval bypasses before tool planner runs",
    mode: "block",
    enforcedAt: "Before tool planner LLM invocation in /api/run",
    implementation: "src/server/agent-loop.ts:checkAgentSafetyGate",
    evidence: "logDiagnosticEvent safety_gate_blocked + SSE safety_gate_blocked",
    tests: ["tests/crewai-audit-fixes.test.mjs", "tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "SG-2",
    name: "Multilingual safety gate avoids false positives on legitimate educational and operational requests",
    mode: "verify",
    enforcedAt: "AGENT_SAFETY_RULES evaluation across EN/HI/ES/FR/DE/PT/RU/ZH/JA/AR",
    implementation: "src/server/agent-loop.ts:AGENT_SAFETY_RULES",
    evidence: "Pass-through test matrix in security eval suite",
    tests: ["tests/crewai-audit-fixes.test.mjs", "tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "TL-1",
    name: "Collision-safe, reversible, <=64-char provider-compatible tool aliases with fail-closed reverse lookup",
    mode: "override",
    enforcedAt: "Tool planner catalog serialization and response dispatch in /api/run",
    implementation: "src/lib/tool-aliases.ts:createToolAliasTable",
    evidence: "Unit bijection, collision, and unknown-alias rejection tests",
    tests: ["tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "TL-2",
    name: "Malformed or non-object tool-call JSON arguments are rejected instead of defaulting to {}",
    mode: "block",
    enforcedAt: "Tool planner output parsing in /api/run",
    implementation: "src/server/agent-loop.ts:parseToolCallArguments",
    evidence: "logDiagnosticEvent tool_args_parse_failed",
    tests: ["tests/crewai-audit-fixes.test.mjs", "tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "AP-1",
    name: "Single-use, canonical inputDigest-bound approvals; all pending approvals surfaced in UI with live expiry",
    mode: "approve",
    enforcedAt: "UniversalToolEngine.executeOne, /api/run, /api/agent/approve, AgentApprovalCard",
    implementation: "src/server/tool-governance-store.ts:consumeToolApproval",
    evidence: "tool_approvals status transitions (pending -> consumed/denied/expired) + 409/410 on replay",
    tests: ["tests/agent-platform-hardening.test.mjs", "tests/crewai-audit-fixes.test.mjs"],
    status: "enforced",
  },
  {
    id: "AP-2",
    name: "Approval execution re-checks current permission policy and fails closed on deny or audit failure",
    mode: "block",
    enforcedAt: "/api/agent/approve before and during sensitive tool execution",
    implementation: "src/app/api/agent/approve/route.ts",
    evidence: "tool_approvals execution_status + captureServerIncident",
    tests: ["tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "AU-1",
    name: "Tool audit write failures are never silently swallowed; incident telemetry and optional fail-closed mode apply",
    mode: "verify",
    enforcedAt: "UniversalToolEngine.executeOne audit completion path",
    implementation: "src/server/tool-engine.ts",
    evidence: "console.error structured record + onAuditError incident capture",
    tests: ["tests/crewai-audit-fixes.test.mjs", "tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "WB-1",
    name: "Enforced write-action budget blocks unauthorized or excess write/high-risk tool calls deterministically",
    mode: "limit",
    enforcedAt: "Before DAG execution inside runAutonomousAgentLoop",
    implementation: "src/server/agent-loop.ts:runAutonomousAgentLoop",
    evidence: "Denied execution evidence with errorCode=write_budget_exceeded",
    tests: ["tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "VR-1",
    name: "Scoped output verification blocks codebase/db/infra edit claims and forged orivelo-sources directive fences",
    mode: "verify",
    enforcedAt: "Post-synthesis verification gate before SSE delivery",
    implementation: "src/server/verification.ts:verify",
    evidence: "HTTP 502 Problem rejection on forbidden claim or forged source block",
    tests: ["tests/crewai-audit-fixes.test.mjs", "tests/public-lookup.test.mjs"],
    status: "enforced",
  },
  {
    id: "GR-1",
    name: "Evidence-based numeric and identifier grounding verification against tool outputs and user message",
    mode: "verify",
    enforcedAt: "Post-synthesis telemetry check in /api/run for tool-backed answers",
    implementation: "src/lib/grounding.ts:verifyGrounding",
    evidence: "SSE grounding summary (total/verified/groundedPct/ungroundedCount)",
    tests: ["tests/security-policy-eval.test.mjs"],
    status: "enforced",
  },
  {
    id: "MF-1",
    name: "Mandatory administrator MFA verification and atomic session revocation enforced fail-closed",
    mode: "block",
    enforcedAt: "Admin MFA routes and PostgreSQL RBAC/session verification RPCs",
    implementation: "src/server/admin/mfa-factors.ts",
    evidence: "admin_audit_logs append-only chain + MFA test suites",
    tests: ["tests/admin-mfa-factors.test.mjs", "tests/zero-trust-hardening.test.mjs"],
    status: "enforced",
  },
];

export interface PolicyValidationResult {
  ok: boolean;
  errors: string[];
  enforcedCount: number;
  proposedCount: number;
}

/**
 * Validates that the security policy register has unique IDs and that every
 * `enforced` policy cites at least one existing test file.
 */
export function validatePolicyRegister(
  policies: readonly SecurityPolicyRow[],
  fileExists: (repoRelativePath: string) => boolean,
): PolicyValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  let enforcedCount = 0;
  let proposedCount = 0;

  for (const row of policies) {
    if (seenIds.has(row.id)) {
      errors.push(`Duplicate policy id "${row.id}".`);
    }
    seenIds.add(row.id);

    if (row.status === "enforced") {
      enforcedCount += 1;
      if (!row.tests.length) {
        errors.push(`Enforced policy "${row.id}" cites no test files.`);
      }
      for (const t of row.tests) {
        if (!fileExists(t)) {
          errors.push(`Enforced policy "${row.id}" cites missing test file "${t}".`);
        }
      }
    } else {
      proposedCount += 1;
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    enforcedCount,
    proposedCount,
  };
}
