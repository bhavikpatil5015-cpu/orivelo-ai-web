/**
 * Orivelo AI — Phase 7.1 AI Code Editor Domain Types
 *
 * Includes future-ready typed contracts for multi-file AI editing,
 * diff review, project intelligence, and secure execution (Phase 7.2+)
 * without shipping any stub/fake execution runtime in Phase 7.1.
 */

export type EditorLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "python"
  | "blood"
  | "html"
  | "css"
  | "json"
  | "sql"
  | "markdown"
  | "yaml"
  | "xml"
  | "shell"
  | "plaintext";

export type EditorEntryKind = "file" | "folder";

export interface EditorProject {
  id: string;
  userId: string;
  name: string;
  description: string;
  defaultBranch: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** True when stored only locally (e.g. before Supabase migration or while offline). */
  localOnly?: boolean;
}

export interface EditorFileEntry {
  id: string;
  projectId: string;
  path: string;
  kind: EditorEntryKind;
  language: EditorLanguage;
  content: string;
  byteSize: number;
  contentHash: string;
  revision: number;
  updatedAt: string;
  /** Client-only dirty flag for unsaved local edits. */
  dirty?: boolean;
  /** Client-only flag indicating content still needs fetching from server. */
  loaded?: boolean;
  /** Client-only local sync status. */
  syncStatus?: "synced" | "dirty" | "saving" | "conflict" | "local";
}

export interface EditorFileRevision {
  id: string;
  fileId: string;
  projectId: string;
  revision: number;
  content: string;
  byteSize: number;
  contentHash: string;
  summary: string;
  createdAt: string;
}

export interface EditorTreeNode {
  name: string;
  path: string;
  kind: EditorEntryKind;
  language?: EditorLanguage;
  dirty?: boolean;
  syncStatus?: EditorFileEntry["syncStatus"];
  children: EditorTreeNode[];
}

export interface EditorSelectionRef {
  filePath: string;
  language: EditorLanguage;
  startLine: number;
  endLine: number;
  text: string;
}

export interface EditorFileRef {
  filePath: string;
  language: EditorLanguage;
  snippet?: string;
}

export interface EditorRelevantFileRef {
  filePath: string;
  language: EditorLanguage;
  role?: string;
  reason?: string;
  exports?: string[];
  imports?: string[];
  importedBy?: string[];
  snippet: string;
}

export interface EditorChatContext {
  codingWorkspace?: boolean;
  projectId?: string;
  projectName?: string;
  activeFilePath?: string;
  openFilePaths?: string[];
  selection?: EditorSelectionRef;
  fileRefs?: EditorFileRef[];
  projectSummary?: string;
  diagnostics?: string[];
  relevantFiles?: EditorRelevantFileRef[];
}

export interface EditorSearchMatch {
  path: string;
  line: number;
  preview: string;
}

export interface EditorToolExecutionResult {
  id: string;
  tool: string;
  ok: boolean;
  summary: string;
  projectId?: string;
  projectName?: string;
  path?: string;
  paths?: string[];
  revision?: number;
  syncMode?: "cloud" | "local";
  content?: string;
  truncated?: boolean;
  files?: Array<{ path: string; kind: EditorEntryKind; language: EditorLanguage; revision: number; dirty?: boolean }>;
  matches?: EditorSearchMatch[];
  checkpointId?: string;
  evidenceId?: string;
  fileRevisions?: Record<string, number>;
  requiresApproval?: boolean;
  executionMode?: "executed" | "static-preflight-only" | "unsupported";
  compilerExecuted?: boolean;
  testsPassed?: number;
  testsFailed?: number;
  error?: string;
}

export type EditorTaskIntent =
  | "general_chat"
  | "project_creation"
  | "file_editing"
  | "debugging"
  | "code_review";

export type EditorPanelTab = "editor" | "files";

export type WorkspaceLayoutMode =
  | "large-desktop"
  | "desktop"
  | "laptop"
  | "tablet"
  | "mobile-landscape-split"
  | "mobile-portrait";

export interface EditorScrollPosition {
  scrollTop: number;
  scrollLeft: number;
  cursorPos: number;
}

export interface ProjectTabSnapshot {
  openFilePaths: string[];
  activeFilePath: string | null;
  scrollPositions: Record<string, EditorScrollPosition>;
}

export interface WorkspacePanelState {
  panelOpen: boolean;
  panelWidth: number;
  panelFullscreen: boolean;
  panelLocked: boolean;
  explorerOpen: boolean;
  explorerWidth: number;
  activeTab: EditorPanelTab;
  activeProjectId: string | null;
  openFilePaths: string[];
  activeFilePath: string | null;
  lastIntent: EditorTaskIntent;
  manualOverride: "opened" | "closed" | null;
  scrollPositions: Record<string, EditorScrollPosition>;
  projectTabs: Record<string, ProjectTabSnapshot>;
}

// ============================================================================
// Future Extension Contracts (Phase 7.2+ — types only, no runtime stubs)
// ============================================================================

export interface FileDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: ReadonlyArray<string>;
}

export interface SearchReplaceHunk {
  search: string;
  replace: string;
}

export interface ProposalChangeInput {
  path: string;
  operation: "create" | "modify" | "delete" | "rename";
  targetPath?: string;
  hunks?: ReadonlyArray<FileDiffHunk | SearchReplaceHunk>;
  proposedContent?: string;
  expectedRevision?: number;
  reason?: string;
}

export interface MultiFileConflict {
  path: string;
  kind: "unsaved_local_changes" | "revision_mismatch" | "missing_file" | "already_exists" | "patch_mismatch" | "sensitive_file" | "invalid_path";
  message: string;
}

export interface PreparedFileChange {
  path: string;
  operation: "create" | "modify" | "delete" | "rename";
  targetPath?: string;
  language: EditorLanguage;
  originalContent: string;
  proposedContent: string;
  hunks: ReadonlyArray<FileDiffHunk>;
  additions: number;
  deletions: number;
  baseRevision: number | null;
  dirtyConflict: boolean;
  revisionConflict: boolean;
  error?: string;
  reason?: string;
  impactedBy?: ReadonlyArray<string>;
  selected: boolean;
}

export interface MultiFileEditProposal {
  id: string;
  projectId: string;
  baseProjectRevision: number;
  summary: string;
  changes: ReadonlyArray<ProposalChangeInput>;
  prepared?: ReadonlyArray<PreparedFileChange>;
  conflicts?: ReadonlyArray<MultiFileConflict>;
  createdAt: number;
}

export interface MultiFileApplyProgress {
  proposalId: string;
  status: "idle" | "validating" | "applying" | "rolling_back" | "completed" | "cancelled" | "failed";
  total: number;
  completed: number;
  currentPath?: string;
  error?: string;
}

export interface EditorCheckpointEntry {
  path: string;
  existed: boolean;
  kind: EditorEntryKind;
  language: EditorLanguage;
  content: string;
  revision: number;
  renamedFrom?: string;
}

export interface EditorCheckpoint {
  id: string;
  projectId: string;
  userId: string;
  summary: string;
  proposalId?: string;
  entries: ReadonlyArray<EditorCheckpointEntry>;
  createdAt: string;
}

export interface ProjectIntelligenceHook {
  indexFile(projectId: string, path: string, content: string): Promise<void>;
  removeFile(projectId: string, path: string): Promise<void>;
  findSymbols(projectId: string, query: string): Promise<ReadonlyArray<{ path: string; name: string; line: number }>>;
}

export interface ExecutionRuntimeAdapter {
  readonly id: string;
  readonly available: boolean;
  runCommand?(projectId: string, command: string, signal: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}
