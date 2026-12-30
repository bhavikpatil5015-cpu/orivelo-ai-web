/**
 * Orivelo AI — Phase 7.3 Multi-File Patch, Diff & Impact Engine
 *
 * Pure, model-independent, zero-dependency engine:
 * - Computes line-level unified diff hunks (`FileDiffHunk[]`)
 * - Applies targeted search/replace hunks or line-anchored unified diff hunks
 * - Validates all paths & blocks sensitive files / traversal / cross-project edits
 * - Detects unsaved local user changes (`dirty`) and concurrent revision conflicts
 * - Uses CodeGraph to surface reverse-dependency impact (`importedBy`)
 */

import { detectLanguageFromPath, EDITOR_LIMITS, utf8ByteLength, validateEditorPath } from "./paths.ts";
import { analyzeBloodSource } from "../blood/diagnostics.ts";
import { bloodAnalyzeTokenStats, bloodFnv1a32 } from "../blood/runtime.ts";
import type { ProjectCodeGraph } from "./codegraph.ts";
import type {
  EditorFileEntry,
  FileDiffHunk,
  MultiFileConflict,
  MultiFileEditProposal,
  PreparedFileChange,
  ProposalChangeInput,
  SearchReplaceHunk,
} from "./types.ts";

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx)|.*credentials.*\.json|secrets?\..*)$/i;

export function isSensitiveFilePath(path: string): boolean {
  return SENSITIVE_FILE_RE.test(path.trim());
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function detectLineEnding(text: string): "\r\n" | "\n" {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (text.replace(/\r\n/g, "").match(/\n/g) ?? []).length;
  return crlfCount > 0 && crlfCount >= lfOnlyCount ? "\r\n" : "\n";
}

function restoreLineEnding(text: string, eol: "\r\n" | "\n"): string {
  return eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text;
}

function leadingIndent(line: string): string {
  const m = line.match(/^[ \t]*/);
  return m ? m[0] : "";
}

/**
 * Computes a deterministic safe apply order for multi-file changes:
 * creates -> modifies -> renames -> deletes (prevents premature removal before references move).
 */
export function computeSafeApplyOrder<T extends { operation: string; path: string }>(
  changes: ReadonlyArray<T>,
): T[] {
  const rank: Record<string, number> = {
    create: 0,
    modify: 1,
    rename: 2,
    delete: 3,
  };
  return [...changes].sort(
    (a, b) => (rank[a.operation] ?? 9) - (rank[b.operation] ?? 9) || a.path.localeCompare(b.path),
  );
}

/**
 * Computes a deterministic Blood WASM FNV-1a fingerprint for a proposal change set.
 * Used to detect duplicate retry loops.
 */
export function fingerprintChanges(
  changes: ReadonlyArray<{ path: string; operation: string; proposedContent?: string; targetPath?: string }>,
): string {
  const canonical = [...changes]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((c) => `${c.operation}:${c.path}:${c.targetPath ?? ""}:${bloodFnv1a32(c.proposedContent ?? "")}`)
    .join("|");
  return bloodFnv1a32(canonical).toString(16).padStart(8, "0");
}

function isSearchReplaceHunk(h: FileDiffHunk | SearchReplaceHunk): h is SearchReplaceHunk {
  return "search" in h && typeof h.search === "string" && typeof h.replace === "string";
}

/**
 * Attempts a unique line-based match ignoring trailing whitespace (Tier 2) or
 * constant indentation shift across all non-empty lines (Tier 3).
 */
function findFlexibleLineMatch(
  docLines: string[],
  searchLines: string[],
  mode: "trim_end" | "indent_shift",
): { pos: number; indentDelta: string } | { ambiguous: true } | null {
  if (!searchLines.length || searchLines.length > docLines.length) return null;

  const firstNonEmpty = searchLines.find((l) => l.trim().length > 0);
  const searchBaseIndent = mode === "indent_shift" && firstNonEmpty ? leadingIndent(firstNonEmpty) : "";
  const norm = (line: string, base: string): string => {
    const trimmedEnd = line.replace(/[ \t]+$/, "");
    if (mode === "trim_end") return trimmedEnd;
    if (trimmedEnd.length === 0) return "";
    return trimmedEnd.startsWith(base) ? trimmedEnd.slice(base.length) : trimmedEnd.trimStart();
  };

  const targetNorm = searchLines.map((l) => norm(l, searchBaseIndent));
  let hit: { pos: number; indentDelta: string } | null = null;

  for (let pos = 0; pos <= docLines.length - searchLines.length; pos++) {
    let docBaseIndent = "";
    if (mode === "indent_shift" && firstNonEmpty) {
      const idx = searchLines.findIndex((l) => l.trim().length > 0);
      docBaseIndent = leadingIndent(docLines[pos + idx] ?? "");
    }
    let matched = true;
    for (let k = 0; k < searchLines.length; k++) {
      const d = norm(docLines[pos + k]!, docBaseIndent);
      if (d !== targetNorm[k]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (hit !== null) return { ambiguous: true };
    hit = {
      pos,
      indentDelta: mode === "indent_shift" ? docBaseIndent : "",
    };
  }
  return hit;
}

function reindentLines(lines: string[], fromBase: string, toBase: string): string[] {
  return lines.map((line) => {
    if (line.trim().length === 0) return "";
    const stripped = line.startsWith(fromBase) ? line.slice(fromBase.length) : line;
    return `${toBase}${stripped}`;
  });
}

type DiffOp = { type: "equal" | "del" | "add"; line: string };

/**
 * Computes a line-level diff using LCS (with a fast prefix/suffix trim and
 * bounded DP table so large files remain fast and memory-safe).
 */
export function computeLineDiff(
  oldText: string,
  newText: string,
  contextLines = 3,
): { hunks: FileDiffHunk[]; additions: number; deletions: number } {
  const oldNorm = normalizeNewlines(oldText);
  const newNorm = normalizeNewlines(newText);
  if (oldNorm === newNorm) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  const a = oldNorm === "" ? [] : oldNorm.split("\n");
  const b = newNorm === "" ? [] : newNorm.split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: a[i]! });
  }

  // Bound DP matrix to ~400k cells to keep Worker/browser CPU fast
  if (midA.length * midB.length <= 400_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const cols = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * cols + j];
          const right = dp[i * cols + (j + 1)];
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "equal", line: midA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: "del", line: midA[i]! });
        i++;
      } else {
        ops.push({ type: "add", line: midB[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ type: "del", line: midA[i++]! });
    while (j < n) ops.push({ type: "add", line: midB[j++]! });
  } else {
    for (const line of midA) ops.push({ type: "del", line });
    for (const line of midB) ops.push({ type: "add", line });
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ type: "equal", line: a[i]! });
  }

  let additions = 0;
  let deletions = 0;
  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type === "add") {
      additions++;
      changeIndices.push(idx);
    } else if (op.type === "del") {
      deletions++;
      changeIndices.push(idx);
    }
  });

  if (changeIndices.length === 0) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  // Group change indices into hunks with surrounding context
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op
  const oldLineAt = new Int32Array(ops.length + 1);
  const newLineAt = new Int32Array(ops.length + 1);
  let ol = 1;
  let nl = 1;
  for (let idx = 0; idx < ops.length; idx++) {
    oldLineAt[idx] = ol;
    newLineAt[idx] = nl;
    const t = ops[idx]!.type;
    if (t === "equal" || t === "del") ol++;
    if (t === "equal" || t === "add") nl++;
  }
  oldLineAt[ops.length] = ol;
  newLineAt[ops.length] = nl;

  const hunks: FileDiffHunk[] = ranges.map(({ start, end }) => {
    const lines: string[] = [];
    let oldLines = 0;
    let newLines = 0;
    for (let k = start; k <= end; k++) {
      const op = ops[k]!;
      if (op.type === "equal") {
        lines.push(` ${op.line}`);
        oldLines++;
        newLines++;
      } else if (op.type === "del") {
        lines.push(`-${op.line}`);
        oldLines++;
      } else {
        lines.push(`+${op.line}`);
        newLines++;
      }
    }
    return {
      oldStart: oldLineAt[start] ?? 1,
      oldLines,
      newStart: newLineAt[start] ?? 1,
      newLines,
      lines,
    };
  });

  return { hunks, additions, deletions };
}

/**
 * Applies search/replace or line-anchored unified diff hunks to `originalContent`.
 * Fails deterministically if any hunk cannot be matched cleanly.
 */
export function applyPatchHunks(
  originalContent: string,
  hunks: ReadonlyArray<FileDiffHunk | SearchReplaceHunk>,
): { ok: true; content: string; matchMode?: "exact" | "trim_end" | "indent_shift" } | { ok: false; reason: string } {
  if (!hunks.length) {
    return { ok: false, reason: "No patch hunks were provided." };
  }

  const originalEol = detectLineEnding(originalContent);
  let working = normalizeNewlines(originalContent);
  let usedMode: "exact" | "trim_end" | "indent_shift" = "exact";

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]!;
    if (isSearchReplaceHunk(hunk)) {
      const search = normalizeNewlines(hunk.search);
      const replace = normalizeNewlines(hunk.replace);
      if (!search) {
        return { ok: false, reason: `Hunk #${idx + 1} has an empty search block.` };
      }
      // Tier 1: exact unique substring match
      const firstIdx = working.indexOf(search);
      if (firstIdx !== -1) {
        const secondIdx = working.indexOf(search, firstIdx + search.length);
        if (secondIdx !== -1) {
          return {
            ok: false,
            reason: `Hunk #${idx + 1} matched multiple locations; provide more context.`,
          };
        }
        working =
          working.slice(0, firstIdx) +
          replace +
          working.slice(firstIdx + search.length);
        continue;
      }

      // Tier 2: unique line match ignoring trailing whitespace
      const docLines = working === "" ? [] : working.split("\n");
      const searchLines = search.split("\n");
      const replaceLines = replace === "" ? [] : replace.split("\n");
      const trimHit = findFlexibleLineMatch(docLines, searchLines, "trim_end");
      if (trimHit && "ambiguous" in trimHit) {
        return {
          ok: false,
          reason: `Hunk #${idx + 1} matched multiple locations after trailing-whitespace normalization.`,
        };
      }
      if (trimHit) {
        docLines.splice(trimHit.pos, searchLines.length, ...replaceLines);
        working = docLines.join("\n");
        usedMode = "trim_end";
        continue;
      }

      // Tier 3: unique line match tolerating constant indentation shift
      const indentHit = findFlexibleLineMatch(docLines, searchLines, "indent_shift");
      if (indentHit && "ambiguous" in indentHit) {
        return {
          ok: false,
          reason: `Hunk #${idx + 1} matched multiple locations after indentation normalization.`,
        };
      }
      if (indentHit) {
        const firstNonEmpty = searchLines.find((l) => l.trim().length > 0) ?? "";
        const searchBase = leadingIndent(firstNonEmpty);
        const adjusted = reindentLines(replaceLines, searchBase, indentHit.indentDelta);
        docLines.splice(indentHit.pos, searchLines.length, ...adjusted);
        working = docLines.join("\n");
        usedMode = "indent_shift";
        continue;
      }

      return {
        ok: false,
        reason: `Hunk #${idx + 1} search block did not match current file content.`,
      };
    }

    // Unified diff hunk (line-anchored, trailing-whitespace tolerant)
    const lines = working === "" ? [] : working.split("\n");
    const expectedOld: string[] = [];
    const replacementNew: string[] = [];
    for (const rawLine of hunk.lines) {
      if (rawLine.startsWith(" ")) {
        const txt = rawLine.slice(1);
        expectedOld.push(txt);
        replacementNew.push(txt);
      } else if (rawLine.startsWith("-")) {
        expectedOld.push(rawLine.slice(1));
      } else if (rawLine.startsWith("+")) {
        replacementNew.push(rawLine.slice(1));
      }
    }

    const anchorIdx = Math.max(0, hunk.oldStart - 1);
    const matchesAt = (pos: number, trimEnd: boolean): boolean => {
      if (pos < 0 || pos + expectedOld.length > lines.length) return false;
      for (let k = 0; k < expectedOld.length; k++) {
        const a = trimEnd ? lines[pos + k]!.replace(/[ \t]+$/, "") : lines[pos + k]!;
        const b = trimEnd ? expectedOld[k]!.replace(/[ \t]+$/, "") : expectedOld[k]!;
        if (a !== b) return false;
      }
      return true;
    };

    let matchPos = -1;
    if (matchesAt(anchorIdx, false)) {
      matchPos = anchorIdx;
    } else {
      // Allow line-shift tolerance (+/- 50 lines)
      for (let delta = 1; delta <= 50; delta++) {
        if (matchesAt(anchorIdx - delta, false)) {
          matchPos = anchorIdx - delta;
          break;
        }
        if (matchesAt(anchorIdx + delta, false)) {
          matchPos = anchorIdx + delta;
          break;
        }
      }
    }
    if (matchPos === -1) {
      for (let delta = 0; delta <= 50; delta++) {
        if (matchesAt(anchorIdx - delta, true)) {
          matchPos = anchorIdx - delta;
          usedMode = "trim_end";
          break;
        }
        if (delta > 0 && matchesAt(anchorIdx + delta, true)) {
          matchPos = anchorIdx + delta;
          usedMode = "trim_end";
          break;
        }
      }
    }

    if (matchPos === -1) {
      return {
        ok: false,
        reason: `Unified hunk #${idx + 1} at line ${hunk.oldStart} did not match current file content.`,
      };
    }

    lines.splice(matchPos, expectedOld.length, ...replacementNew);
    working = lines.join("\n");
  }

  return { ok: true, content: restoreLineEnding(working, originalEol), matchMode: usedMode };
}

export interface PrepareProposalInput {
  proposalId: string;
  projectId: string;
  proposalProjectId?: string;
  projectRevision: number;
  summary: string;
  changes: ReadonlyArray<ProposalChangeInput>;
  files: ReadonlyArray<EditorFileEntry>;
  codeGraph?: ProjectCodeGraph;
}

/**
 * Validates, resolves patches, detects conflicts (dirty user edits & revision
 * mismatches), computes line-level diffs, and runs CodeGraph impact analysis.
 */
export function prepareMultiFileProposal(
  input: PrepareProposalInput,
): MultiFileEditProposal {
  const conflicts: MultiFileConflict[] = [];
  const prepared: PreparedFileChange[] = [];
  const seenPaths = new Set<string>();

  if (input.proposalProjectId && input.proposalProjectId !== input.projectId) {
    conflicts.push({
      path: "*",
      kind: "invalid_path",
      message: "Cross-project modification blocked: proposal targets a different project.",
    });
    return {
      id: input.proposalId,
      projectId: input.projectId,
      baseProjectRevision: input.projectRevision,
      summary: input.summary,
      changes: input.changes,
      prepared: [],
      conflicts,
      createdAt: Date.now(),
    };
  }

  const fileByPath = new Map<string, EditorFileEntry>();
  for (const f of input.files) {
    if (f.projectId === input.projectId) {
      fileByPath.set(f.path, f);
    }
  }

  for (const change of input.changes) {
    const pathCheck = validateEditorPath(change.path);
    if (!pathCheck.ok) {
      conflicts.push({
        path: change.path,
        kind: "invalid_path",
        message: pathCheck.reason,
      });
      continue;
    }
    const cleanPath = pathCheck.path;
    if (seenPaths.has(cleanPath.toLowerCase())) {
      conflicts.push({
        path: cleanPath,
        kind: "invalid_path",
        message: `Duplicate operation on "${cleanPath}" in the same proposal.`,
      });
      continue;
    }
    seenPaths.add(cleanPath.toLowerCase());

    if (isSensitiveFilePath(cleanPath)) {
      conflicts.push({
        path: cleanPath,
        kind: "sensitive_file",
        message: `Protected sensitive file "${cleanPath}" cannot be modified or deleted automatically.`,
      });
      continue;
    }

    const existing = fileByPath.get(cleanPath);
    const caseCollision = !existing && input.files.some(f => f.projectId === input.projectId && f.path.toLowerCase() === cleanPath.toLowerCase());
    if (caseCollision || (existing && (existing.kind !== "file" || (!existing.loaded && !existing.dirty)))) {
      conflicts.push({ path: cleanPath, kind: "invalid_path", message: "Path conflicts with another entry, is a folder, or its contents are not loaded." });
      continue;
    }
    const language = existing?.language ?? detectLanguageFromPath(cleanPath);
    const impactedBy = input.codeGraph?.getImporters(input.projectId, cleanPath) ?? [];

    if (change.operation === "create") {
      if (existing) {
        conflicts.push({
          path: cleanPath,
          kind: "already_exists",
          message: `Cannot create "${cleanPath}" because it already exists.`,
        });
      }
      const rawCreateAlias = (change as unknown as { content?: unknown }).content;
      const proposedContent =
        typeof change.proposedContent === "string"
          ? change.proposedContent
          : typeof rawCreateAlias === "string"
            ? rawCreateAlias
            : "";
      if (utf8ByteLength(proposedContent) > EDITOR_LIMITS.MAX_FILE_BYTES) {
        conflicts.push({
          path: cleanPath,
          kind: "invalid_path",
          message: `Proposed content for "${cleanPath}" exceeds 512 KiB limit.`,
        });
        continue;
      }
      const diff = computeLineDiff("", proposedContent);
      prepared.push({
        path: cleanPath,
        operation: "create",
        language,
        originalContent: "",
        proposedContent,
        hunks: diff.hunks,
        additions: diff.additions,
        deletions: diff.deletions,
        baseRevision: null,
        dirtyConflict: Boolean(existing?.dirty),
        revisionConflict: Boolean(existing),
        error: existing ? "File already exists" : undefined,
        reason: change.reason,
        impactedBy,
        selected: !existing,
      });
      continue;
    }

    if (!existing) {
      conflicts.push({
        path: cleanPath,
        kind: "missing_file",
        message: `Target file "${cleanPath}" was not found in the project.`,
      });
      prepared.push({
        path: cleanPath,
        operation: change.operation,
        targetPath: change.targetPath,
        language,
        originalContent: "",
        proposedContent: change.proposedContent ?? "",
        hunks: [],
        additions: 0,
        deletions: 0,
        baseRevision: null,
        dirtyConflict: false,
        revisionConflict: true,
        error: "File not found",
        reason: change.reason,
        impactedBy,
        selected: false,
      });
      continue;
    }

    const dirtyConflict = Boolean(existing.dirty);
    if (dirtyConflict) {
      conflicts.push({
        path: cleanPath,
        kind: "unsaved_local_changes",
        message: `"${cleanPath}" has unsaved local edits in the editor.`,
      });
    }

    const revisionConflict =
      typeof change.expectedRevision === "number" &&
      change.expectedRevision !== existing.revision;
    if (revisionConflict) {
      conflicts.push({
        path: cleanPath,
        kind: "revision_mismatch",
        message: `"${cleanPath}" changed concurrently (expected rev ${change.expectedRevision}, current rev ${existing.revision}).`,
      });
    }

    if (change.operation === "delete") {
      const diff = computeLineDiff(existing.content, "");
      prepared.push({
        path: cleanPath,
        operation: "delete",
        language: existing.language,
        originalContent: existing.content,
        proposedContent: "",
        hunks: diff.hunks,
        additions: 0,
        deletions: diff.deletions,
        baseRevision: existing.revision,
        dirtyConflict,
        revisionConflict,
        reason: change.reason,
        impactedBy,
        selected: !dirtyConflict && !revisionConflict,
      });
      continue;
    }

    if (change.operation === "rename") {
      const targetCheck = validateEditorPath(change.targetPath ?? "");
      if (!targetCheck.ok) {
        conflicts.push({
          path: cleanPath,
          kind: "invalid_path",
          message: `Invalid rename target for "${cleanPath}": ${targetCheck.reason}`,
        });
        continue;
      }
      if (isSensitiveFilePath(targetCheck.path)) {
        conflicts.push({
          path: cleanPath,
          kind: "sensitive_file",
          message: `Cannot rename into protected path "${targetCheck.path}".`,
        });
        continue;
      }
      const targetExists = input.files.some(f => f.projectId === input.projectId && f.path.toLowerCase() === targetCheck.path.toLowerCase());
      if (targetExists) {
        conflicts.push({
          path: targetCheck.path,
          kind: "already_exists",
          message: `Cannot rename "${cleanPath}" to "${targetCheck.path}": destination already exists.`,
        });
      }
      prepared.push({
        path: cleanPath,
        operation: "rename",
        targetPath: targetCheck.path,
        language: existing.language,
        originalContent: existing.content,
        proposedContent: existing.content,
        hunks: [],
        additions: 0,
        deletions: 0,
        baseRevision: existing.revision,
        dirtyConflict,
        revisionConflict: revisionConflict || targetExists,
        error: targetExists ? "Destination already exists" : undefined,
        reason: change.reason,
        impactedBy,
        selected: !dirtyConflict && !revisionConflict && !targetExists,
      });
      continue;
    }

    // operation === "modify"
    let nextContent = "";
    let patchError: string | undefined;
    const rawAliasContent = (change as unknown as { content?: unknown }).content;
    const rawProposed =
      typeof change.proposedContent === "string"
        ? change.proposedContent
        : typeof rawAliasContent === "string"
          ? rawAliasContent
          : undefined;
    if (change.hunks && change.hunks.length > 0) {
      const applied = applyPatchHunks(existing.content, change.hunks);
      if (!applied.ok) {
        patchError = applied.reason;
        conflicts.push({
          path: cleanPath,
          kind: "patch_mismatch",
          message: `${cleanPath}: ${applied.reason}`,
        });
      } else {
        nextContent = applied.content;
      }
    } else if (typeof rawProposed === "string") {
      nextContent = rawProposed;
    } else {
      patchError = "No hunks or proposedContent provided.";
      conflicts.push({
        path: cleanPath,
        kind: "patch_mismatch",
        message: `${cleanPath}: ${patchError}`,
      });
    }

    // Blood WASM structural verification: catch newly introduced unbalanced delimiters
    if (
      !patchError &&
      ["typescript", "tsx", "javascript", "jsx", "json", "blood"].includes(language)
    ) {
      const prevStats = bloodAnalyzeTokenStats(existing.content);
      const nextStats = bloodAnalyzeTokenStats(nextContent);
      const introducedBrace = prevStats.braceBalance === 0 && nextStats.braceBalance !== 0;
      const introducedParen = prevStats.parenBalance === 0 && nextStats.parenBalance !== 0;
      const introducedBracket = prevStats.bracketBalance === 0 && nextStats.bracketBalance !== 0;
      if (introducedBrace || introducedParen || introducedBracket) {
        const issues = [
          introducedBrace ? `braces(${nextStats.braceBalance})` : "",
          introducedParen ? `parens(${nextStats.parenBalance})` : "",
          introducedBracket ? `brackets(${nextStats.bracketBalance})` : "",
        ].filter(Boolean);
        patchError = `Patch introduces unbalanced delimiters: ${issues.join(", ")}.`;
        conflicts.push({
          path: cleanPath,
          kind: "patch_mismatch",
          message: `${cleanPath}: ${patchError}`,
        });
      } else if (language === "blood") {
        const bloodErr = analyzeBloodSource(nextContent, cleanPath).find(
          (d) => d.severity === "error",
        );
        if (bloodErr) {
          patchError = `Blood syntax diagnostic [${bloodErr.code}]: ${bloodErr.message}`;
          conflicts.push({
            path: cleanPath,
            kind: "patch_mismatch",
            message: `${cleanPath}: ${patchError}`,
          });
        }
      }
    }

    if (!patchError && utf8ByteLength(nextContent) > EDITOR_LIMITS.MAX_FILE_BYTES) {
      patchError = "Proposed content exceeds 512 KiB limit.";
      conflicts.push({
        path: cleanPath,
        kind: "invalid_path",
        message: `${cleanPath}: ${patchError}`,
      });
    }

    const diff = patchError
      ? { hunks: [], additions: 0, deletions: 0 }
      : computeLineDiff(existing.content, nextContent);

    prepared.push({
      path: cleanPath,
      operation: "modify",
      language: existing.language,
      originalContent: existing.content,
      proposedContent: patchError ? existing.content : nextContent,
      hunks: diff.hunks,
      additions: diff.additions,
      deletions: diff.deletions,
      baseRevision: existing.revision,
      dirtyConflict,
      revisionConflict,
      error: patchError,
      reason: change.reason,
      impactedBy,
      selected: !patchError && !dirtyConflict && !revisionConflict,
    });
  }

  return {
    id: input.proposalId,
    projectId: input.projectId,
    baseProjectRevision: input.projectRevision,
    summary: input.summary,
    changes: input.changes,
    prepared: computeSafeApplyOrder(prepared),
    conflicts,
    createdAt: Date.now(),
  };
}


/** Check the reviewed snapshot against current local state immediately before applying. */
export function validatePreparedChanges(
  projectId: string,
  changes: ReadonlyArray<PreparedFileChange>,
  files: ReadonlyArray<EditorFileEntry>,
): string | null {
  const relevant = files.filter(f => f.projectId === projectId);
  const reserved = new Set<string>();
  const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const overlaps = (a: string, b: string) => samePath(a, b) || a.toLowerCase().startsWith(b.toLowerCase() + "/") || b.toLowerCase().startsWith(a.toLowerCase() + "/");
  for (const item of changes) {
    const paths = item.operation === "rename" ? [item.path, item.targetPath] : [item.path];
    for (const path of paths) {
      if (!path || !validateEditorPath(path).ok || isSensitiveFilePath(path) || [...reserved].some(p => overlaps(p, path))) {
        return "Overlapping, protected or invalid edit paths. Review a new proposal.";
      }
      reserved.add(path);
    }
    const existing = relevant.find(f => samePath(f.path, item.path));
    const stale = () => `"${item.path}" changed since review. Review a new proposal before applying.`;
    if (item.operation === "create") {
      if (existing || relevant.some(f => (f.kind === "file" && overlaps(f.path, item.path)) || f.path.toLowerCase().startsWith(item.path.toLowerCase() + "/"))) return stale();
    } else {
      if (!existing || existing.path !== item.path || existing.kind !== "file" ||
          (!existing.loaded && !existing.dirty) || existing.revision !== item.baseRevision ||
          existing.content !== item.originalContent || Boolean(existing.dirty) !== item.dirtyConflict ||
          relevant.some(f => f.path.toLowerCase().startsWith(item.path.toLowerCase() + "/"))) return stale();
    }
    if (item.operation === "rename" && item.targetPath &&
        relevant.some(f => samePath(f.path, item.targetPath!) || f.path.toLowerCase().startsWith(item.targetPath!.toLowerCase() + "/") || (f.kind === "file" && item.targetPath!.toLowerCase().startsWith(f.path.toLowerCase() + "/")))) return stale();
  }
  return null;
}
