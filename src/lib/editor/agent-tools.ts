/**
 * Orivelo AI — Validated Editor Agent Tools & Command Parser
 *
 * Connects Agent mode directly to real, validated workspace editor operations:
 * - create_project
 * - open_project
 * - list_files
 * - create_file
 * - read_file
 * - edit_file
 * - save_file
 * - rename_file
 * - delete_file
 * - run_file (isolated JS/TS sandbox, honest static preflight for Blood, unsupported for Python)
 * - run_tests (multi-file JS/TS regression suite via Blood Execution Engine)
 *
 * Strictly NO shell, NO host terminal, and NO unsandboxed execution.
 * Every path is validated via `validateEditorPath` and every payload via Zod.
 */

import { z } from "zod";
import { EDITOR_LIMITS, validateEditorPath } from "./paths.ts";
import type { ProjectTemplateId } from "./templates.ts";

const safePathSchema = z
  .string()
  .min(1)
  .max(EDITOR_LIMITS.MAX_PATH_LENGTH)
  .refine((p) => validateEditorPath(p).ok, {
    message: "Invalid project-relative path.",
  });

export const editorToolCallSchema = z.discriminatedUnion("tool", [
  z.object({
    tool: z.literal("create_project"),
    name: z.string().trim().min(1).max(120),
    template: z
      .enum(["empty", "typescript", "python", "web", "sql-notes"])
      .optional(),
    description: z.string().trim().max(500).optional(),
  }),
  z.object({
    tool: z.literal("open_project"),
    projectId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(120).optional(),
  }),
  z.object({
    tool: z.literal("list_files"),
    projectId: z.string().uuid().optional(),
  }),
  z.object({
    tool: z.literal("search_files"),
    projectId: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(200),
    caseSensitive: z.boolean().optional(),
    limit: z.int().min(1).max(50).optional(),
  }),
  z.object({
    tool: z.literal("create_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
    kind: z.enum(["file", "folder"]).default("file"),
    content: z.string().max(EDITOR_LIMITS.MAX_FILE_BYTES).default(""),
  }),
  z.object({
    tool: z.literal("read_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
  }),
  z.object({
    tool: z.literal("edit_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
    content: z.string().max(EDITOR_LIMITS.MAX_FILE_BYTES),
  }),
  z.object({
    tool: z.literal("save_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema.optional(),
  }),
  z.object({
    tool: z.literal("rename_file"),
    projectId: z.string().uuid().optional(),
    oldPath: safePathSchema,
    newPath: safePathSchema,
  }),
  z.object({
    tool: z.literal("delete_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
  }),
  z.object({
    tool: z.literal("run_file"),
    projectId: z.string().uuid().optional(),
    path: safePathSchema,
  }),
  z.object({
    tool: z.literal("run_tests"),
    projectId: z.string().uuid().optional(),
  }),
]);

export type EditorToolCall = z.infer<typeof editorToolCallSchema>;

export interface EditorToolResult {
  ok: boolean;
  summary: string;
  markdown: string;
}

const QUESTION_OR_TUTORIAL_RE =
  /^(?:how\s+(?:do|can|to)|what\s+is|why\s+|explain\s+|teach\s+|tutorial|guide\s+me|tell\s+me\s+how|help\s+me\s+understand)\b|(?:kaise\s+banate|kya\s+hota|कैसे\s+बना|क्या\s+होता|કેવી\s+રીતે|कसे\s+बनवायचे)/iu;

function detectTemplateFromText(text: string): ProjectTemplateId {
  const lower = text.toLowerCase();
  if (/\b(?:python|py|fastapi|flask|django)\b/.test(lower)) return "python";
  if (/\b(?:html|css|web|website|webpage|static\s+site|landing)\b/.test(lower)) return "web";
  if (/\b(?:sql|postgres|database|schema)\b/.test(lower)) return "sql-notes";
  if (/\b(?:empty|blank)\b/.test(lower)) return "empty";
  return "typescript";
}

function cleanProjectName(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[.,;!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function extractFencedCode(prompt: string): string | null {
  const match = prompt.match(/```(?:[a-z0-9_+-]+)?\s*\n([\s\S]*?)```/i);
  return match ? match[1] : null;
}

/**
 * Parses an unambiguous, executable editor command from natural language.
 * Returns null for general Q&A, tutorials, or ambiguous requests so they flow
 * normally to the LLM without accidental side effects.
 */
export function parseEditorCommand(prompt: string): EditorToolCall | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 600_000) return null;

  // Never intercept questions/tutorials asking "how to create a project", etc.
  if (QUESTION_OR_TUTORIAL_RE.test(trimmed)) return null;

  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const fenced = extractFencedCode(trimmed);

  // 1. Create project
  // Examples:
  //   "Create project name is hello"
  //   "create a new project named hello"
  //   "create typescript project called my-app"
  //   "new project hello"
  //   "naya project banao hello" / "creat projct hello"
  const createMatch =
    firstLine.match(
      /^(?:please\s+)?(?:create|make|start|initialize|init|new)\s+(?:a\s+|an\s+|me\s+a\s+)?(?:new\s+)?(?:(?:typescript|ts|python|py|web|html|sql|empty|blank)\s+)?project\s+(?:name(?:d|\s+is)?|called|titled)\s*[:=-]?\s*["'`]?([^"'`\n,.!?]+?)["'`]?(?:\s+(?:using|with)\s+(?:template\s+)?(empty|blank|typescript|ts|python|py|web|html|sql))?[.!]*$/i,
    ) ||
    firstLine.match(
      /^(?:please\s+)?(?:create|make|start|initialize|init|new)\s+(?:a\s+|an\s+|me\s+a\s+)?(?:new\s+)?(?:(?:typescript|ts|python|py|web|html|sql|empty|blank)\s+)?project\s+["'`]([^"'`\n]+)["'`][.!]*$/i,
    ) ||
    firstLine.match(
      /^(?:please\s+)?(?:create|new)\s+(?:(?:typescript|ts|python|py|web|html|sql|empty|blank)\s+)?project\s+([a-zA-Z0-9][a-zA-Z0-9 _-]{0,79})[.!]*$/i,
    ) ||
    firstLine.match(
      /^(?:ek\s+)?(?:naya|new)?\s*(?:(?:typescript|ts|python|py|web|html|sql|empty|blank)\s+)?project\s+(?:banao|banavo|create\s+karo)\s+(?:name\s+)?["'`]?([a-zA-Z0-9][a-zA-Z0-9 _-]{0,79})["'`]?[.!]*$/i,
    );

  if (createMatch) {
    const rawName = cleanProjectName(createMatch[1] ?? "");
    // Guard against phrases like "create project with login and auth"
    if (
      rawName &&
      !/^(?:with|for|that|using|in|to|from|and|about|like|is|name|named|called|please)$/i.test(
        rawName,
      ) &&
      !/\b(?:tutorial|example|guide|explanation)\b/i.test(rawName)
    ) {
      const explicitTpl = createMatch[2];
      const template = detectTemplateFromText(explicitTpl ?? firstLine);
      const parsed = editorToolCallSchema.safeParse({
        tool: "create_project",
        name: rawName,
        template,
      });
      if (parsed.success) return parsed.data;
    }
  }

  // 2. Open project
  const openProjMatch = firstLine.match(
    /^(?:please\s+)?(?:open|switch\s+to|load)\s+(?:the\s+)?project\s+(?:name(?:d|\s+is)?|called)?\s*[:=-]?\s*["'`]?([^"'`\n,.!?]+?)["'`]?[.!]*$/i,
  );
  if (openProjMatch) {
    const rawName = cleanProjectName(openProjMatch[1] ?? "");
    if (rawName) {
      const isUuid = z.string().uuid().safeParse(rawName).success;
      const parsed = editorToolCallSchema.safeParse({
        tool: "open_project",
        ...(isUuid ? { projectId: rawName } : { name: rawName }),
      });
      if (parsed.success) return parsed.data;
    }
  }

  // 3. List files
  if (
    /^(?:please\s+)?(?:list|show|display)\s+(?:all\s+)?(?:the\s+)?(?:project\s+)?files(?:\s+in\s+(?:this|the|current)\s+project)?[.!]*$/i.test(
      firstLine,
    )
  ) {
    return { tool: "list_files" };
  }

  // 3b. Search files
  const searchMatch = firstLine.match(
    /^(?:please\s+)?(?:search|find|grep)\s+(?:(?:in|across)\s+(?:the\s+|this\s+)?(?:project\s+)?files\s+for|files\s+for)\s+["'`]?([^"'`\n]+?)["'`]?(?:\s+in\s+(?:the\s+|this\s+)?project)?[.!]*$/i,
  ) || firstLine.match(
    /^(?:please\s+)?(?:search|find)\s+["'`]([^"'`\n]+?)["'`]\s+in\s+(?:the\s+|this\s+)?(?:project|files|codebase)[.!]*$/i,
  );
  if (searchMatch) {
    const q = (searchMatch[1] ?? "").trim();
    if (q) {
      const parsed = editorToolCallSchema.safeParse({
        tool: "search_files",
        query: q,
      });
      if (parsed.success) return parsed.data;
    }
  }

  // 4. Save file / save changes
  const saveMatch = firstLine.match(
    /^(?:please\s+)?save\s+(?:the\s+)?(?:changes|all(?:\s+files)?|current\s+file|file\s+([^\s"'`]+)|([^\s"'`]+\.[a-z0-9]+))[.!]*$/i,
  );
  if (saveMatch) {
    const targetPath = (saveMatch[1] ?? saveMatch[2] ?? "").replace(/[.,;!?]+$/g, "");
    if (!targetPath) {
      return { tool: "save_file" };
    }
    const parsed = editorToolCallSchema.safeParse({
      tool: "save_file",
      path: targetPath,
    });
    if (parsed.success) return parsed.data;
  }

  // 5. Create folder
  const createFolderMatch = firstLine.match(
    /^(?:please\s+)?(?:create|make|add)\s+(?:a\s+|the\s+)?(?:new\s+)?folder\s+(?:named\s+|called\s+)?["'`]?([^\s"'`]+)["'`]?[.!]*$/i,
  );
  if (createFolderMatch) {
    const p = (createFolderMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "create_file",
      path: p,
      kind: "folder",
      content: "",
    });
    if (parsed.success) return parsed.data;
  }

  // 6. Create file (optionally with inline text or fenced code block)
  const createFileMatch = firstLine.match(
    /^(?:please\s+)?(?:create|make|add)\s+(?:a\s+|the\s+)?(?:new\s+)?file\s+(?:named\s+|called\s+)?["'`]?([^\s"'`]+)["'`]?(?:\s+with(?:\s+content)?\s*[:=-]?\s*(.*))?$/i,
  );
  if (createFileMatch) {
    const p = (createFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const inlineRest = (createFileMatch[2] ?? "").trim();
    const content =
      fenced !== null
        ? fenced
        : inlineRest.replace(/^["'`]|["'`]$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "create_file",
      path: p,
      kind: "file",
      content,
    });
    if (parsed.success) return parsed.data;
  }

  // 7. Read / open file
  const readFileMatch = firstLine.match(
    /^(?:please\s+)?(?:read|open|show|view|cat)\s+(?:the\s+)?(?:file\s+)?["'`]?((?:[a-zA-Z0-9_.-]+\/)*(?:\.[a-zA-Z0-9_-]+|[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+))["'`]?[.!]*$/i,
  );
  if (readFileMatch) {
    const p = (readFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "read_file",
      path: p,
    });
    if (parsed.success) return parsed.data;
  }

  // 8. Edit file (requires explicit content via fenced code block or "with ...")
  const editFileMatch = firstLine.match(
    /^(?:please\s+)?(?:edit|update|overwrite|replace|set)\s+(?:the\s+)?(?:file\s+)?["'`]?([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)["'`]?(?:\s+(?:with|to)(?:\s+content)?\s*[:=-]?\s*(.*))?$/i,
  );
  if (editFileMatch) {
    const p = (editFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const inlineRest = (editFileMatch[2] ?? "").trim();
    const content =
      fenced !== null
        ? fenced
        : inlineRest
          ? inlineRest.replace(/^["'`]|["'`]$/g, "")
          : null;
    if (content !== null) {
      const parsed = editorToolCallSchema.safeParse({
        tool: "edit_file",
        path: p,
        content,
      });
      if (parsed.success) return parsed.data;
    }
  }

  // 9. Rename / move file
  const renameFileMatch = firstLine.match(
    /^(?:please\s+)?(?:rename|move)\s+(?:the\s+)?(?:file\s+|folder\s+)?["'`]?([a-zA-Z0-9_./-]+)["'`]?\s+(?:to|as|into)\s+["'`]?([a-zA-Z0-9_./-]+)["'`]?[.!]*$/i,
  );
  if (renameFileMatch) {
    const oldPath = (renameFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const newPath = (renameFileMatch[2] ?? "").replace(/[.,;!?]+$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "rename_file",
      oldPath,
      newPath,
    });
    if (parsed.success) return parsed.data;
  }

  // 10. Delete / remove file (routed to proposal confirmation)
  const deleteFileMatch = firstLine.match(
    /^(?:please\s+)?(?:delete|remove|rm)\s+(?:the\s+)?(?:file\s+)?["'`]?([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)["'`]?[.!]*$/i,
  );
  if (deleteFileMatch) {
    const p = (deleteFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "delete_file",
      path: p,
    });
    if (parsed.success) return parsed.data;
  }

  // 11. Run project tests
  if (
    /^(?:please\s+)?(?:run|execute)\s+(?:all\s+|the\s+|project\s+)?(?:regression\s+)?tests?(?:\s+in\s+(?:this|the|current)\s+project)?[.!]*$/i.test(
      firstLine,
    )
  ) {
    return { tool: "run_tests" };
  }

  // 12. Run file in isolated JS/TS runtime (or honest Blood static / Python status)
  const runFileMatch = firstLine.match(
    /^(?:please\s+)?(?:run|execute)\s+(?:the\s+)?(?:file\s+|script\s+)?["'`]?([a-zA-Z0-9_./-]+\.(?:m?[jt]s|cjs|cts|blood|py))["'`]?[.!]*$/i,
  );
  if (runFileMatch) {
    const p = (runFileMatch[1] ?? "").replace(/[.,;!?]+$/g, "");
    const parsed = editorToolCallSchema.safeParse({
      tool: "run_file",
      path: p,
    });
    if (parsed.success) return parsed.data;
  }

  return null;
}

/**
 * Formats a concise fenced `orivelo-editor` block for verified or failed actions.
 */
export function formatEditorEventBlock(payload: Record<string, unknown>): string {
  return `\`\`\`orivelo-editor\n${JSON.stringify(payload)}\n\`\`\``;
}
