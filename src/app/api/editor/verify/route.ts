import { z } from "zod";
import { analyzeBloodSource } from "@/lib/blood/diagnostics";
import { ProjectCodeGraph } from "@/lib/editor/codegraph";
import { analyzeFixFailure } from "@/lib/editor/fix-recovery";
import { bundleMultiFileModules } from "@/lib/editor/module-runtime";
import { prepareMultiFileProposal } from "@/lib/editor/patch-engine";
import { buildRegressionPlan } from "@/lib/editor/regression-runner";
import type { EditorFileEntry, ProposalChangeInput } from "@/lib/editor/types";
import { detectLanguageFromPath, validateEditorPath } from "@/lib/editor/paths";
import { identity } from "@/server/auth";
import {
  body,
  checkDistributedRateLimit,
  Problem,
  route,
} from "@/server/security";

const fileInputSchema = z.object({
  path: z.string().min(1).max(240).refine((p) => validateEditorPath(p).ok),
  content: z.string().max(524_288),
  revision: z.int().min(1).optional(),
  dirty: z.boolean().optional(),
});

const validateProposalSchema = z.object({
  action: z.literal("validate_proposal"),
  projectId: z.string().trim().min(1).max(128),
  summary: z.string().max(400).default(""),
  files: z.array(fileInputSchema).max(100),
  changes: z
    .array(
      z.object({
        path: z.string().min(1).max(240),
        operation: z.enum(["create", "modify", "delete", "rename"]),
        targetPath: z.string().max(240).optional(),
        proposedContent: z.string().max(524_288).optional(),
        content: z.string().max(524_288).optional(),
        hunks: z.array(z.any()).max(50).optional(),
        expectedRevision: z.int().min(1).optional(),
        reason: z.string().max(240).optional(),
      }),
    )
    .min(1)
    .max(25),
});

const bundleCheckSchema = z.object({
  action: z.literal("bundle_check"),
  entryPath: z.string().min(1).max(240).refine((p) => validateEditorPath(p).ok),
  files: z.array(fileInputSchema).min(1).max(64),
  rejectCycles: z.boolean().optional(),
});

const regressionPlanSchema = z.object({
  action: z.literal("regression_plan"),
  projectId: z.string().trim().min(1).max(128),
  changedPaths: z.array(z.string().min(1).max(240)).max(50),
  files: z.array(fileInputSchema).min(1).max(120),
});

const analyzeFailureSchema = z.object({
  action: z.literal("analyze_failure"),
  errorMessage: z.string().max(2000).optional(),
  conflictMessages: z.array(z.string().max(500)).max(25).optional(),
  filePath: z.string().max(240).optional(),
  fileContent: z.string().max(262_144).optional(),
});

const verifySchema = z.discriminatedUnion("action", [
  validateProposalSchema,
  bundleCheckSchema,
  regressionPlanSchema,
  analyzeFailureSchema,
]);

function toEditorFiles(
  projectId: string,
  files: Array<z.infer<typeof fileInputSchema>>,
): EditorFileEntry[] {
  return files.map((f) => ({
    id: `v:${f.path}`,
    projectId,
    path: f.path,
    kind: "file",
    language: detectLanguageFromPath(f.path),
    content: f.content,
    byteSize: new TextEncoder().encode(f.content).byteLength,
    contentHash: "",
    revision: f.revision ?? 1,
    updatedAt: new Date().toISOString(),
    dirty: Boolean(f.dirty),
    loaded: true,
  }));
}

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("editor_verify", id, 40, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many requests. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, verifySchema, 1024 * 1024);

  if (input.action === "validate_proposal") {
    const entries = toEditorFiles(input.projectId, input.files);
    const graph = new ProjectCodeGraph();
    await graph.indexProject(input.projectId, entries);
    const proposal = prepareMultiFileProposal({
      proposalId: crypto.randomUUID(),
      projectId: input.projectId,
      projectRevision: 1,
      summary: input.summary,
      changes: input.changes as ProposalChangeInput[],
      files: entries,
      codeGraph: graph,
    });
    return {
      ok: (proposal.conflicts?.length ?? 0) === 0,
      conflicts: proposal.conflicts ?? [],
      preparedCount: proposal.prepared?.length ?? 0,
      applyOrder: (proposal.prepared ?? []).map((p) => ({
        path: p.path,
        operation: p.operation,
        additions: p.additions,
        deletions: p.deletions,
        error: p.error ?? null,
      })),
      validationMode: "static-preflight-only",
    };
  }

  if (input.action === "bundle_check") {
    const res = bundleMultiFileModules(input.entryPath, input.files, {
      rejectCycles: input.rejectCycles,
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        message: res.message,
        path: res.path ?? null,
      };
    }
    return {
      ok: true,
      entryPath: res.entryPath,
      modules: res.modules,
      hasCycle: res.hasCycle,
      totalBytes: res.totalBytes,
      warnings: res.warnings,
    };
  }

  if (input.action === "regression_plan") {
    const entries = toEditorFiles(input.projectId, input.files);
    const graph = new ProjectCodeGraph();
    await graph.indexProject(input.projectId, entries);
    const plan = buildRegressionPlan(
      input.projectId,
      input.changedPaths,
      entries,
      graph,
    );
    // Explicitly labeled static-preflight validation (distinct from compiler-based test execution).
    const bloodStaticChecks = plan.bloodTestPaths.map((bp) => {
      const f = entries.find((e) => e.path === bp);
      const diagnostics = f ? analyzeBloodSource(f.content, bp) : [];
      return {
        path: bp,
        mode: "static-preflight-only" as const,
        compilerExecuted: false,
        errorCount: diagnostics.filter((d) => d.severity === "error").length,
        diagnostics: diagnostics.slice(0, 10).map((d) => ({
          code: d.code,
          severity: d.severity,
          line: d.line ?? null,
          message: d.message,
        })),
      };
    });
    return {
      ok: bloodStaticChecks.every((c) => c.errorCount === 0),
      jsTestPaths: plan.jsTestPaths,
      bloodStaticChecks,
      affectedPaths: plan.affectedPaths,
      note: "Static checks do not execute the Blood compiler. Run `blood test` in CI for compiler-verified execution.",
    };
  }

  const analysis = analyzeFixFailure({
    errorMessage: input.errorMessage,
    conflictMessages: input.conflictMessages,
    filePath: input.filePath,
    fileContent: input.fileContent,
  });
  return {
    ok: true,
    category: analysis.category,
    retryStrategy: analysis.retryStrategy,
    retryable: analysis.retryable,
    summary: analysis.summary,
    details: analysis.details,
  };
});
