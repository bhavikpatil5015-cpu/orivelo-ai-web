/**
 * Orivelo AI — Validated Structured-Action Protocol for Orivelo Linux Engine
 *
 * Parses `<orivelo_action>{"tool":"...","input":{...}}</orivelo_action>` blocks
 * emitted by Qwen into strict Zod-validated local Linux Engine tool invocations.
 */

import { z } from "zod";
import { normalizePath } from "./dev-workspace.ts";

export const LINUX_TOOL_NAMES = [
  "write_file",
  "patch_file",
  "delete_file",
  "read_file",
  "list_files",
  "exec",
  "install_deps",
  "run_tests",
  "start_dev_server",
  "preview_url",
] as const;

export type LinuxToolName = (typeof LINUX_TOOL_NAMES)[number];

const SENSITIVE_PATH_RE =
  /(^|\/)(\.env(\.|$)|\.git(\/|$)|node_modules(\/|$)|\.ssh(\/|$)|wrangler\.jsonc$|secrets?\.)|\.(pem|key|p12|pfx)$/i;

export function normalizeSafeRelPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, "");
  const clean = normalizePath(trimmed);
  if (!clean || SENSITIVE_PATH_RE.test(clean)) return null;
  return clean;
}

const safeRelPathSchema = z
  .string()
  .min(1)
  .max(200)
  .transform((val, ctx) => {
    const norm = normalizeSafeRelPath(val);
    if (!norm) {
      ctx.addIssue({
        code: "custom",
        message: `Unsafe or invalid workspace path: ${val}`,
      });
      return z.NEVER;
    }
    return norm;
  });

export const linuxToolSchemas = {
  write_file: z.object({
    path: safeRelPathSchema,
    content: z.string().max(262_144),
  }),
  patch_file: z.object({
    path: safeRelPathSchema,
    before: z.string().min(1).max(128_000),
    after: z.string().max(128_000),
  }),
  delete_file: z.object({
    path: safeRelPathSchema,
  }),
  read_file: z.object({
    path: safeRelPathSchema,
  }),
  list_files: z.object({
    path: z.string().max(200).optional(),
  }),
  exec: z.object({
    command: z.string().trim().min(1).max(8000),
    cwd: z.string().max(200).optional(),
  }),
  install_deps: z.object({
    packages: z.array(z.string().trim().min(1).max(100)).max(12).optional(),
    packageJsonContent: z.string().max(120_000).optional(),
  }),
  run_tests: z.object({
    command: z.string().trim().min(1).max(2000).optional(),
    packageJsonContent: z.string().max(120_000).optional(),
  }),
  start_dev_server: z.object({
    command: z.string().trim().min(1).max(2000).optional(),
    port: z.number().int().min(1024).max(65535).default(3000),
  }),
  preview_url: z.object({
    port: z.number().int().min(1024).max(65535).default(3000),
  }),
} as const;

export interface ParsedLinuxAction {
  id: string;
  tool: LinuxToolName;
  input: Record<string, unknown>;
}

export interface ParsedLinuxActionsResult {
  actions: ParsedLinuxAction[];
  cleanText: string;
  errors: string[];
}

function normalizeAliases(
  tool: LinuxToolName,
  rawInput: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...rawInput };
  if (tool === "write_file") {
    if (out.content === undefined) {
      out.content = out.code ?? out.text ?? out.data;
    }
    delete out.code;
    delete out.text;
    delete out.data;
  } else if (tool === "patch_file") {
    if (out.before === undefined) out.before = out.search ?? out.old;
    if (out.after === undefined) {
      out.after = out.content ?? out.replacement ?? out.new;
    }
    delete out.search;
    delete out.old;
    delete out.content;
    delete out.replacement;
    delete out.new;
  } else if (tool === "exec") {
    if (out.command === undefined) out.command = out.cmd;
    delete out.cmd;
  }
  return out;
}

export function parseLinuxStructuredActions(
  rawText: string,
  turnIndex = 0,
): ParsedLinuxActionsResult {
  const actions: ParsedLinuxAction[] = [];
  const errors: string[] = [];
  const regex = /<orivelo_action>\s*([\s\S]*?)\s*<\/orivelo_action>/gi;
  let idx = 0;

  const cleanText = rawText
    .replace(regex, (_match, inner: string) => {
      idx += 1;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(inner.trim());
      } catch (err) {
        errors.push(
          `Action #${idx}: invalid JSON (${err instanceof Error ? err.message : "parse error"})`,
        );
        return "";
      }

      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        errors.push(`Action #${idx}: must be a JSON object.`);
        return "";
      }

      const obj = parsedJson as { tool?: unknown; input?: unknown };
      const toolName = typeof obj.tool === "string" ? obj.tool.trim() : "";
      if (!LINUX_TOOL_NAMES.includes(toolName as LinuxToolName)) {
        errors.push(`Action #${idx}: unsupported tool "${toolName}".`);
        return "";
      }

      const typedTool = toolName as LinuxToolName;
      const rawInput =
        obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : {};
      const normalized = normalizeAliases(typedTool, rawInput);
      const schema = linuxToolSchemas[typedTool];
      const validated = schema.safeParse(normalized);
      if (!validated.success) {
        errors.push(
          `Action #${idx} (${typedTool}): ${validated.error.issues[0]?.message ?? "invalid input"}`,
        );
        return "";
      }

      actions.push({
        id: `linux_${turnIndex}_${idx}`,
        tool: typedTool,
        input: validated.data as Record<string, unknown>,
      });
      return "";
    })
    .trim();

  const incomplete = /<orivelo_action>[^]*$/i.test(cleanText);
  if (incomplete) errors.push("Incomplete action block. Emit one smaller complete action.");
  return { actions, cleanText: incomplete ? cleanText.replace(/<orivelo_action>[^]*$/i, "").trim() : cleanText, errors };
}

export const LINUX_ACTION_INSTRUCTIONS = `You are Orivelo AI executing through the unified Orivelo workspace kernel. Projects are saved in the shared filesystem; Chat is the primary delivery surface and IDE is optional. Linux boots only when actual shell execution is required.
To build, modify, test, or preview a project, emit one or more <orivelo_action> blocks using ONLY these tools:

- write_file: {"tool":"write_file","input":{"path":"index.html","content":"<!doctype html>..."}}
- patch_file: {"tool":"patch_file","input":{"path":"app.js","before":"old","after":"new"}}
- delete_file: {"tool":"delete_file","input":{"path":"old.js"}}
- read_file: {"tool":"read_file","input":{"path":"package.json"}}
- list_files: {"tool":"list_files","input":{}}
- exec: {"tool":"exec","input":{"command":"ls -la /workspace"}}
- install_deps: {"tool":"install_deps","input":{"packages":["bash"]}}
- run_tests: {"tool":"run_tests","input":{"command":"node --test"}}
- start_dev_server: {"tool":"start_dev_server","input":{"port":3000}}
- preview_url: {"tool":"preview_url","input":{"port":3000}}

Rules:
1. NEVER paste full code only in markdown when asked to build or edit an app — ALWAYS emit <orivelo_action> blocks to create/edit real files in /workspace.
2. On contextual follow-ups like "Do what you want", "go ahead", "continue", "your choice", or "make it better", immediately pick sensible modern defaults and build/update real files using <orivelo_action>. Do NOT ask unnecessary follow-up questions or reply with suggestions instead of building.
3. Build multi-file apps sequentially (for example: index.html, then styles.css, then app.js, then preview_url). Emit exactly ONE complete file write per turn so each file completes cleanly within free-tier neuron budgets without truncating.
4. For static HTML/CSS/JS websites, create the needed files and call preview_url to compile and validate local references in the lightweight workspace. Use exec only for genuine shell/build/test requirements; do not boot Linux just to list files. Never claim browser behavior was tested by preview compilation.
5. For Alpine packages, use install_deps with plain Alpine package names (e.g. bash, nodejs, npm, python3, py3-pip, git). Inside Alpine, run commands with "alpine run <command>".
6. There is NO external cloud sandbox or remote preview URL. For local JS/TS modules use relative imports. For npm projects provide an integrity-pinned package-lock.json, request install_deps with no Alpine package names, then run the project build in Alpine. Only supported static build outputs (dist/, out/, build/) can be exported into Chat. No unrestricted guest network or server port forwarding. Never fabricate an external URL or command output.
7. Wait for [TOOL_RESULTS] after emitting actions, fix any errors if a command fails, and only summarize after files and verification succeed.`;

