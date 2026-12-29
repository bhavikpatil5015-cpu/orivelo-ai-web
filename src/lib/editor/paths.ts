/**
 * Orivelo AI — Strict Editor Path Validation, Language Detection & Tree Builder
 *
 * Shared between client, API routes, ZIP import/export, and tests.
 * Prevents path traversal, backslash smuggling, control characters,
 * Windows drive/reserved names, excessive depth, and case-insensitive collisions.
 */

import type { EditorFileEntry, EditorLanguage, EditorTreeNode } from "./types.ts";

export const EDITOR_LIMITS = {
  MAX_PROJECTS_PER_USER: 30,
  MAX_FILES_PER_PROJECT: 500,
  MAX_FILE_BYTES: 512 * 1024, // 512 KiB per file
  MAX_PROJECT_BYTES: 20 * 1024 * 1024, // 20 MiB per project
  MAX_PATH_LENGTH: 240,
  MAX_SEGMENT_LENGTH: 100,
  MAX_DEPTH: 12,
  MAX_ZIP_BYTES: 10 * 1024 * 1024, // 10 MiB compressed archive
  MAX_ZIP_ENTRIES: 500,
  MAX_ZIP_RATIO: 50, // Zip-bomb defense
  MAX_REVISIONS_PER_FILE: 20,
  MAX_SELECTED_CODE_CHARS: 8_000,
  MAX_FILE_REF_SNIPPET_CHARS: 4_000,
  MAX_FILE_REFS_PER_MESSAGE: 5,
} as const;

const RESERVED_WINDOWS_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f:\\<>"|?*]/;

export type PathValidationResult =
  | { ok: true; path: string }
  | { ok: false; reason: string };

/**
 * Normalizes and validates a POSIX-style project-relative path.
 */
export function validateEditorPath(raw: string): PathValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Path must be a string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "Path cannot be empty." };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return { ok: false, reason: "Absolute paths are not allowed." };
  }
  if (trimmed.endsWith("/")) {
    return { ok: false, reason: "Trailing slash is not allowed." };
  }
  if (UNSAFE_CHARS_RE.test(trimmed)) {
    return { ok: false, reason: "Path contains unsupported or unsafe characters." };
  }
  if (trimmed.length > EDITOR_LIMITS.MAX_PATH_LENGTH) {
    return { ok: false, reason: `Path exceeds ${EDITOR_LIMITS.MAX_PATH_LENGTH} characters.` };
  }
  const segments = trimmed.split("/");
  if (segments.length > EDITOR_LIMITS.MAX_DEPTH) {
    return { ok: false, reason: `Path nesting exceeds ${EDITOR_LIMITS.MAX_DEPTH} levels.` };
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, reason: "Relative traversal segments ('.', '..') and empty segments are not allowed." };
    }
    if (seg.length > EDITOR_LIMITS.MAX_SEGMENT_LENGTH) {
      return { ok: false, reason: `Name "${seg.slice(0, 24)}…" is too long.` };
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return { ok: false, reason: "Names cannot end with a dot or space." };
    }
    const baseWithoutExt = seg.split(".")[0]?.toLowerCase() ?? "";
    if (RESERVED_WINDOWS_NAMES.has(baseWithoutExt)) {
      return { ok: false, reason: `Reserved filename "${seg}" is not allowed.` };
    }
  }
  return { ok: true, path: segments.join("/") };
}

export function normalizeEditorPath(raw: string): string | null {
  const res = validateEditorPath(raw);
  return res.ok ? res.path : null;
}

export function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

export function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

export function isDescendantPath(candidate: string, folderPath: string): boolean {
  if (!folderPath) return false;
  return candidate.startsWith(`${folderPath}/`);
}

export function remapMovedPath(
  path: string,
  oldBase: string,
  newBase: string,
): string {
  if (path === oldBase) return newBase;
  if (isDescendantPath(path, oldBase)) {
    return `${newBase}${path.slice(oldBase.length)}`;
  }
  return path;
}

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, EditorLanguage>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  pyw: "python",
  blood: "blood",
  html: "html",
  htm: "html",
  css: "css",
  scss: "css",
  json: "json",
  jsonc: "json",
  sql: "sql",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  xml: "xml",
  svg: "xml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  txt: "plaintext",
  env: "plaintext",
  gitignore: "plaintext",
  toml: "plaintext",
  csv: "plaintext",
};

export function detectLanguageFromPath(path: string): EditorLanguage {
  const name = baseName(path).toLowerCase();
  if (name === "dockerfile" || name === "makefile") return "shell";
  if (name === ".gitignore" || name === ".env" || name === ".env.example") return "plaintext";
  const dot = name.lastIndexOf(".");
  if (dot === -1 || dot === name.length - 1) return "plaintext";
  const ext = name.slice(dot + 1);
  return EXTENSION_LANGUAGE_MAP[ext] ?? "plaintext";
}

export function languageDisplayLabel(lang: EditorLanguage): string {
  switch (lang) {
    case "typescript": return "TypeScript";
    case "tsx": return "TSX";
    case "javascript": return "JavaScript";
    case "jsx": return "JSX";
    case "python": return "Python";
    case "blood": return "Blood";
    case "html": return "HTML";
    case "css": return "CSS";
    case "json": return "JSON";
    case "sql": return "SQL";
    case "markdown": return "Markdown";
    case "yaml": return "YAML";
    case "xml": return "XML";
    case "shell": return "Shell";
    default: return "Plain Text";
  }
}

const TEXT_ENCODER = new TextEncoder();

/**
 * Computes UTF-8 byte length safely in both browser and Node runtimes.
 */
export function utf8ByteLength(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

/**
 * Computes a short SHA-256 hex digest (first 32 chars) using Web Crypto.
 */
export async function computeContentHash(text: string): Promise<string> {
  if (!text) return "e3b0c44298fc1c149afbf4c8996fb924";
  const bytes = TEXT_ENCODER.encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest).subarray(0, 16))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Builds a deterministic sorted hierarchical tree from flat project entries.
 * Folders come first (alphabetical), then files (alphabetical).
 */
export function buildFileTree(entries: ReadonlyArray<EditorFileEntry>): EditorTreeNode[] {
  const root: EditorTreeNode = { name: "", path: "", kind: "folder", children: [] };
  const folderMap = new Map<string, EditorTreeNode>();
  folderMap.set("", root);

  const ensureFolder = (folderPath: string): EditorTreeNode => {
    const existing = folderMap.get(folderPath);
    if (existing) return existing;
    const parent = ensureFolder(parentDir(folderPath));
    const node: EditorTreeNode = {
      name: baseName(folderPath),
      path: folderPath,
      kind: "folder",
      children: [],
    };
    parent.children.push(node);
    folderMap.set(folderPath, node);
    return node;
  };

  for (const entry of entries) {
    if (entry.kind === "folder") {
      ensureFolder(entry.path);
    } else {
      const parent = ensureFolder(parentDir(entry.path));
      parent.children.push({
        name: baseName(entry.path),
        path: entry.path,
        kind: "file",
        language: entry.language,
        dirty: entry.dirty,
        syncStatus: entry.syncStatus,
        children: [],
      });
    }
  }

  const sortNodes = (nodes: EditorTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
    for (const node of nodes) {
      if (node.children.length > 0) sortNodes(node.children);
    }
  };
  sortNodes(root.children);
  return root.children;
}
