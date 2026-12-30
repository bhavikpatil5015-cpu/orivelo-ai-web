/**
 * Orivelo AI — Validated Structured Editor Events & Intent Detection
 *
 * Strictly validates all model-emitted or user-triggered workspace actions.
 * Never executes arbitrary shell commands or unvalidated strings.
 */

import { z } from "zod";
import { validateEditorPath } from "./paths.ts";
import type { EditorTaskIntent } from "./types.ts";

const safePathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine((p) => validateEditorPath(p).ok, {
    message: "Invalid project-relative file path",
  });

const openFileEventSchema = z.object({
  type: z.literal("open_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema,
  line: z.int().min(1).max(1_000_000).optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const createProjectEventSchema = z.object({
  type: z.literal("create_project"),
  projectId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  template: z
    .enum(["empty", "typescript", "python", "web", "sql-notes"])
    .optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const openProjectEventSchema = z.object({
  type: z.literal("open_project"),
  projectId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const listFilesEventSchema = z.object({
  type: z.literal("list_files"),
  projectId: z.string().uuid().optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const searchFilesEventSchema = z.object({
  type: z.literal("search_files"),
  projectId: z.string().uuid().optional(),
  query: z.string().trim().min(1).max(200),
  caseSensitive: z.boolean().optional(),
  limit: z.int().min(1).max(50).optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const createFileEventSchema = z.object({
  type: z.literal("create_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema,
  kind: z.enum(["file", "folder"]).optional(),
  content: z.string().max(524_288).optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const readFileEventSchema = z.object({
  type: z.literal("read_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema,
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const editFileEventSchema = z
  .object({
    type: z.literal("edit_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
    content: z.string().max(524_288).optional(),
    summary: z.string().max(240).optional(),
    status: z.enum(["suggested", "verified", "failed"]).optional(),
  })
  .refine(
    (v) =>
      v.status === "verified" ||
      v.status === "failed" ||
      typeof v.content === "string",
    {
      message: "edit_file requires content string when executable",
      path: ["content"],
    },
  );

const saveFileEventSchema = z.object({
  type: z.literal("save_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema.optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const renameFileEventSchema = z.object({
  type: z.literal("rename_file"),
  projectId: z.string().uuid().optional(),
  oldPath: safePathSchema,
  newPath: safePathSchema,
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const deleteFileEventSchema = z.object({
  type: z.literal("delete_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema,
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const searchReplaceHunkSchema = z.object({
  search: z.string().min(1).max(65_536),
  replace: z.string().max(65_536),
});

const fileDiffHunkSchema = z.object({
  oldStart: z.int().min(1).max(1_000_000),
  oldLines: z.int().min(0).max(100_000),
  newStart: z.int().min(1).max(1_000_000),
  newLines: z.int().min(0).max(100_000),
  lines: z.array(z.string().max(4096)).min(1).max(2000),
});

const proposalChangeSchema = z.object({
  path: safePathSchema,
  operation: z.enum(["create", "modify", "delete", "rename"]),
  targetPath: safePathSchema.optional(),
  hunks: z.array(z.union([searchReplaceHunkSchema, fileDiffHunkSchema])).max(50).optional(),
  content: z.string().max(524_288).optional(),
  proposedContent: z.string().max(524_288).optional(),
  expectedRevision: z.int().min(1).optional(),
  reason: z.string().max(240).optional(),
});

const proposeEditsEventSchema = z.object({
  type: z.literal("propose_edits"),
  proposalId: z.string().min(1).max(120).optional(),
  projectId: z.string().uuid().optional(),
  checkpointId: z.string().min(1).max(120).optional(),
  summary: z.string().max(400).optional(),
  changes: z.array(proposalChangeSchema).min(1).max(25),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const navigatePanelEventSchema = z.object({
  type: z.literal("navigate_panel"),
  panel: z.enum(["editor", "files", "fullscreen", "chat"]),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const runFileEventSchema = z.object({
  type: z.literal("run_file"),
  projectId: z.string().uuid().optional(),
  path: safePathSchema,
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

const runTestsEventSchema = z.object({
  type: z.literal("run_tests"),
  projectId: z.string().uuid().optional(),
  summary: z.string().max(240).optional(),
  status: z.enum(["suggested", "verified", "failed"]).optional(),
});

export const editorEventSchema = z.discriminatedUnion("type", [
  openFileEventSchema,
  createProjectEventSchema,
  openProjectEventSchema,
  listFilesEventSchema,
  searchFilesEventSchema,
  createFileEventSchema,
  readFileEventSchema,
  editFileEventSchema,
  saveFileEventSchema,
  renameFileEventSchema,
  deleteFileEventSchema,
  proposeEditsEventSchema,
  navigatePanelEventSchema,
  runFileEventSchema,
  runTestsEventSchema,
]);

export type EditorEvent = z.infer<typeof editorEventSchema>;

/**
 * Safely parses and validates a JSON string from an `orivelo-editor` code block.
 * Returns null if malformed or violating schema/path rules.
 */
export function parseEditorEvent(rawJson: string): EditorEvent | null {
  if (!rawJson || rawJson.length > 1_048_576) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const checked = editorEventSchema.safeParse(parsed);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

const PROJECT_CREATION_RE =
  /\b(?:create|scaffold|start|build|generate|make|initialize|init|new)\s+(?:a\s+|an\s+|me\s+a\s+)?(?:new\s+)?(?:[a-z0-9.+-]+\s+){0,2}?(?:project|app|application|website|webpage|web\s+app|api|backend|frontend|component|script|repo(?:sitory)?|starter|template)\b/i;

const FILE_EDITING_RE =
  /\b(?:edit|modify|update|refactor|rewrite|add\s+(?:a\s+)?(?:function|class|method|component|route|hook|file)|create\s+(?:a\s+)?file|rename\s+(?:the\s+)?file|open\s+(?:the\s+)?file|in\s+[\w./-]+\.(?:tsx?|jsx?|py|html|css|json|sql|md))\b/i;

const DEBUGGING_RE =
  /\b(?:debug|fix\s+(?:this|the|my)|stack\s*trace|traceback|type\s*error|syntax\s*error|reference\s*error|runtime\s*error|exception|bug\s+in|broken\s+code|failing\s+test|why\s+(?:is|does)\s+(?:this|my)\s+(?:code|function|app|script|query))\b/i;

const CODE_REVIEW_RE =
  /\b(?:review\s+(?:this|the|my)\s+(?:code|file|pr|diff|component|function)|audit\s+(?:this|my)\s+(?:code|file|project)|inspect\s+[\w./-]+\.(?:tsx?|jsx?|py|html|css|json|sql))\b/i;

/**
 * Classifies whether a user message strongly warrants opening the AI Code Editor panel.
 * Normal Q&A, research, writing, and casual conversations return `general_chat`
 * so the workspace stays clean and full-width.
 */
export function detectEditorIntent(prompt: string): EditorTaskIntent {
  const q = prompt.trim();
  if (!q || q.length < 4) return "general_chat";
  if (PROJECT_CREATION_RE.test(q)) return "project_creation";
  if (DEBUGGING_RE.test(q)) return "debugging";
  if (FILE_EDITING_RE.test(q)) return "file_editing";
  if (CODE_REVIEW_RE.test(q)) return "code_review";
  return "general_chat";
}

export function shouldAutoOpenEditor(intent: EditorTaskIntent): boolean {
  return (
    intent === "project_creation" ||
    intent === "file_editing" ||
    intent === "debugging"
  );
}
