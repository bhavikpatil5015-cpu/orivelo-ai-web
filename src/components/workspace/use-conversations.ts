import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { makeId } from "@/lib/workspace";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelCodingAgentRun,
  generateText,
  runCodingAgentStream,
  upload,
  type Progress,
} from "@/lib/orivelo-service";
import { AdaptiveStreamBuffer } from "@/lib/stream-buffer";
import {
  MAX_PROMPT_CHARS,
  CODING_CHAT_PROJECT,
  Pending,
  addPrompt,
  deliver,
  draftKey,
  promptFor,
  type Message,
  type Draft,
  type Conversation,
  type Mode,
  type OriveloState,
} from "@/lib/workspace";

import {
  MAX_TOOL_LOOP_STEPS,
  computeToolCallSignature,
  describeOverflowEvent,
  extractEditorToolBlocks,
  formatToolResultsForContinuation,
  stripToolBlocksForDisplay,
} from "@/lib/editor/tool-loop";
import {
  acquireAgentRunLock,
  buildEvidenceSummary,
  canResumeCheckpoint,
  computeOperationIdempotencyKey,
  createAgentRunState,
  createRunCheckpoint,
  detectManualEditConflicts,
  detectProseEvidenceContradiction,
  evidenceFromToolResult,
  finalizeAgentRun,
  isAgentRunLockedByOtherTab,
  recordToolEvidence,
  releaseAgentRunLock,
  restoreRunCheckpoint,
  transitionAgentPhase,
  validateToolCallForRun,
  type AgentRunCheckpoint,
  type AgentRunState,
} from "@/lib/editor/agent-controller";
import {
  idbDeleteAgentRunCheckpoint,
  idbListAgentRunCheckpoints,
  idbPutAgentRunCheckpoint,
} from "@/lib/editor/indexeddb";
import type { EditorFileEntry } from "@/lib/editor/types";
import type { EditorEvent } from "@/lib/editor/events";
import type {
  EditorChatContext,
  EditorToolExecutionResult,
} from "@/lib/editor/types";

export type ChatProgress = Progress & { promptId?: string; replacingId?: string };

export function useConversations(
  conversations: Conversation[],
  current: Conversation | undefined,
  mode: Mode,
  update: (
    edit: (s: OriveloState) => OriveloState,
    options?: { immediate?: boolean },
  ) => Promise<void>,
  userId: string,
  select: (id: string) => void,
  editorHooks?: {
    getEditorContext?: (promptText?: string, pinnedProjectId?: string | null) => EditorChatContext | undefined;
    onPromptIntent?: (promptText: string) => void;
    executeEditorCommand?: (promptText: string) => Promise<string | null>;
    executeEditorToolEvent?: (
      event: EditorEvent,
      session?: {
        projectId: string | null;
        createdProjectId?: string | null;
        idempotencyKey?: string;
      },
    ) => Promise<{
      ok: boolean;
      result: EditorToolExecutionResult;
      cardMarkdown: string;
    }>;
    getProjectFilesSnapshot?: (projectId: string) => EditorFileEntry[];
    selectProjectForRecovery?: (projectId: string) => boolean;
  },
  codingWorkspace = false,
) {
  const [streams, setStreams] = useState<Record<string, ChatProgress>>({});
  const [recoverableRuns, setRecoverableRuns] = useState<
    Array<{ conversationId: string; checkpoint: AgentRunCheckpoint; lockedByOtherTab?: boolean }>
  >([]);
  const tabIdRef = useRef<string>("tab-init");
  useEffect(() => {
    if (tabIdRef.current === "tab-init") {
      tabIdRef.current =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `tab-${Date.now().toString(36)}`;
    }
  }, []);
  const selectedModel = DEFAULT_WORKERS_AI_MODEL;
  const [pending] = useState(() => new Pending());
  const buffersRef = useRef<Map<string, AdaptiveStreamBuffer>>(new Map());
  const streamMetaRef = useRef<Map<string, ChatProgress>>(new Map());
  const activeRunRef = useRef<
    Map<
      string,
      {
        promptId: string;
        original?: Message;
        verifiedCards?: string[];
        runState?: AgentRunState;
        doRunId?: string;
        doProjectId?: string | null;
      }
    >
  >(new Map());
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const [notice, setNotice] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  const key = draftKey(current?.id ?? null, mode, codingWorkspace);
  const draft = drafts.get(key) ?? { text: "", files: [] };

  const flash = useCallback((text: string) => {
    if (!mounted.current) return;
    clearTimeout(timer.current);
    setNotice(text);
    timer.current = setTimeout(() => setNotice(""), 3000);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const buffers = buffersRef.current;
    const streamMeta = streamMetaRef.current;
    const activeRuns = activeRunRef.current;
    const onVisibility = () => {
      for (const buffer of buffers.values()) {
        buffer.handleVisibilityChange();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      for (const buffer of buffers.values()) {
        buffer.stop();
      }
      buffers.clear();
      streamMeta.clear();
      activeRuns.clear();
      pending.cancelMissing(new Set());
    };
  }, [pending]);

  useEffect(() => {
    const ids = new Set(conversations.map((c) => c.id));
    pending.cancelMissing(ids);
  }, [conversations, pending]);

  // Automatically detect recoverable interrupted checkpoints after refresh/reopen.
  // Explicitly cancelled and completed tasks are NEVER surfaced as auto-resumable.
  const refreshRecoverableRuns = useCallback(async () => {
    if (!codingWorkspace || !userId) {
      setRecoverableRuns([]);
      return;
    }
    const list = await idbListAgentRunCheckpoints(userId);
    const valid: Array<{
      conversationId: string;
      checkpoint: AgentRunCheckpoint;
      lockedByOtherTab?: boolean;
    }> = [];
    for (const item of list) {
      const check = canResumeCheckpoint(item.checkpoint, userId);
      if (!check.resumable) continue;
      const verified = await restoreRunCheckpoint(item.checkpoint);
      if (!verified.ok) continue;
      valid.push({
        conversationId: item.conversationId,
        checkpoint: { ...item.checkpoint, state: verified.state },
        lockedByOtherTab: isAgentRunLockedByOtherTab(
          userId,
          item.conversationId,
          tabIdRef.current,
        ),
      });
    }
    if (mounted.current) setRecoverableRuns(valid);
  }, [codingWorkspace, userId]);

  useEffect(() => {
    const t = setTimeout(() => {
      void refreshRecoverableRuns();
    }, 0);
    return () => clearTimeout(t);
  }, [refreshRecoverableRuns]);

  function edit(change: Partial<Draft>) {
    setDrafts((previous) => {
      const prev = previous.get(key) ?? { text: "", files: [] };
      const nextDraft = { ...prev, ...change };
      if (prev.text === nextDraft.text && prev.files === nextDraft.files) {
        return previous;
      }
      return new Map(previous).set(key, nextDraft);
    });
  }

  const discard = useCallback((id: string) => {
    setDrafts((previous) => {
      if (!previous.has(id)) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }, []);

  const generate = useCallback(
    async function generate(
      id: string,
      prompt: Message,
      signal: AbortSignal,
      original?: Message,
      files: File[] = [],
      saved?: Promise<void>,
      resolvedMode?: Mode,
      resumeFromState?: AgentRunState,
    ) {
      if (codingWorkspace && !acquireAgentRunLock(userId, id, tabIdRef.current)) {
        flash("This task is already running in another browser tab.");
        return;
      }
      setBusy((s) => new Set(s).add(id));
      let delivered = false;
      activeRunRef.current.set(id, { promptId: prompt.id, original });
      const initialMeta: ChatProgress = { stage: "Thinking…", content: "", promptId: prompt.id, replacingId: original?.id };
      streamMetaRef.current.set(id, initialMeta);
      setStreams((old) => ({ ...old, [id]: initialMeta }));

      const prevBuffer = buffersRef.current.get(id);
      if (prevBuffer) prevBuffer.stop();
      let resolveDrain: (() => void) | null = null;
      let pendingRafId: number | null = null;
      let pendingRendered: string | null = null;
      const cancelPendingFrame = () => {
        if (pendingRafId !== null) {
          if (typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(pendingRafId);
          } else {
            clearTimeout(pendingRafId as unknown as ReturnType<typeof setTimeout>);
          }
          pendingRafId = null;
        }
        pendingRendered = null;
      };
      const flushRenderedNow = (rendered: string) => {
        cancelPendingFrame();
        if (!mounted.current || signal.aborted) return;
        const meta = streamMetaRef.current.get(id) ?? {
          stage: "Responding",
          content: "",
        };
        const next = { ...meta, content: rendered };
        streamMetaRef.current.set(id, next);
        setStreams((old) => ({ ...old, [id]: next }));
      };
      const scheduleRendered = (rendered: string) => {
        if (!rendered) {
          flushRenderedNow("");
          return;
        }
        pendingRendered = rendered;
        if (pendingRafId !== null) return;
        const commit = () => {
          pendingRafId = null;
          const latest = pendingRendered;
          pendingRendered = null;
          if (latest === null || !mounted.current || signal.aborted) return;
          const meta = streamMetaRef.current.get(id) ?? {
            stage: "Responding",
            content: "",
          };
          const next = { ...meta, content: latest };
          streamMetaRef.current.set(id, next);
          setStreams((old) => ({ ...old, [id]: next }));
        };
        pendingRafId =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame(commit)
            : (setTimeout(commit, 16) as unknown as number);
      };
      const buffer = new AdaptiveStreamBuffer({
        reducedMotion: true,
        onUpdate: scheduleRendered,
        onComplete: (finalText) => {
          flushRenderedNow(finalText);
          resolveDrain?.();
          resolveDrain = null;
        },
      });
      buffersRef.current.set(id, buffer);
      const waitForDrain = (finalText: string) =>
        new Promise<void>((resolve) => {
          if (signal.aborted || !mounted.current) {
            cancelPendingFrame();
            resolve();
            return;
          }
          resolveDrain = resolve;
          buffer.complete(finalText);
        });

      try {
        const report = (status: Progress) => {
          if (signal.aborted) return;
          const currentMeta = streamMetaRef.current.get(id);
          const nextMeta: ChatProgress = {
            ...status,
            promptId: prompt.id,
            replacingId: original?.id,
            content: status.content ? (currentMeta?.content ?? "") : "",
          };
          streamMetaRef.current.set(id, nextMeta);
          const metaChanged =
            !currentMeta ||
            currentMeta.stage !== nextMeta.stage ||
            currentMeta.site !== nextMeta.site ||
            currentMeta.image !== nextMeta.image ||
            currentMeta.browser?.step !== nextMeta.browser?.step ||
            currentMeta.browser?.status !== nextMeta.browser?.status ||
            (currentMeta.steps?.length ?? 0) !== (nextMeta.steps?.length ?? 0);
          if (!status.content) {
            cancelPendingFrame();
            setStreams((old) => ({ ...old, [id]: nextMeta }));
          } else if (metaChanged && pendingRafId === null) {
            setStreams((old) => ({ ...old, [id]: nextMeta }));
          }
          if (status.content) {
            buffer.push(status.content);
          } else if (currentMeta?.content) {
            buffer.reset();
          }
        };

        await saved;
        signal.throwIfAborted();

        // Execute real, validated editor commands directly through the shared
        // controller instead of burning an LLM turn or returning tutorials.
        if (files.length === 0 && !original && editorHooks?.executeEditorCommand) {
          const directResult = await editorHooks.executeEditorCommand(prompt.content);
          if (signal.aborted) return;
          if (directResult !== null) {
            const answer: Message = {
              id: makeId(),
              role: "assistant",
              content: directResult,
              createdAt: Date.now(),
              replyTo: prompt.id,
            };
            delivered = true;
            await update((state) => deliver(state, id, answer), { immediate: true });
            return;
          }
        }

        const fileIds = prompt.fileIds?.slice() ?? [];
        for (const file of files) {
          const fileId = await upload(userId, file, signal, (percent) =>
            report({
              stage: "Uploading " + file.name + " · " + percent + "%",
              content: "",
            }),
          );
          fileIds.push(fileId);
          const uploaded = [...fileIds];
          await update(
            (s) => ({
              ...s,
              conversations: s.conversations.map((c) =>
                c.id === id
                  ? {
                      ...c,
                      messages: c.messages.map((m) =>
                        m.id === prompt.id ? { ...m, fileIds: uploaded } : m,
                      ),
                    }
                  : c,
              ),
            }),
            { immediate: true },
          );
        }

        const buildSerializedEditorContext = (edCtx: EditorChatContext | undefined) =>
          edCtx &&
          (edCtx.codingWorkspace ||
            edCtx.projectId ||
            edCtx.activeFilePath ||
            edCtx.selection ||
            edCtx.fileRefs?.length)
            ? {
                ...(edCtx.codingWorkspace ? { codingWorkspace: true } : {}),
                projectId: edCtx.projectId,
                projectName: edCtx.projectName,
                activeFilePath: edCtx.activeFilePath,
                openFilePaths: edCtx.openFilePaths?.slice(0, 10),
                ...(edCtx.selection
                  ? {
                      selectedCode: edCtx.selection.text.slice(0, 8000),
                      selectedLanguage: edCtx.selection.language,
                      selectedStartLine: edCtx.selection.startLine,
                      selectedEndLine: edCtx.selection.endLine,
                    }
                  : {}),
                ...(edCtx.fileRefs?.length
                  ? {
                      fileRefs: edCtx.fileRefs.slice(0, 5).map((r) => ({
                        path: r.filePath,
                        language: r.language,
                        ...(r.snippet ? { snippet: r.snippet.slice(0, 4000) } : {}),
                      })),
                    }
                  : {}),
                ...(edCtx.projectSummary
                  ? { projectSummary: edCtx.projectSummary.slice(0, 2400) }
                  : {}),
                ...(edCtx.diagnostics?.length
                  ? { diagnostics: edCtx.diagnostics.slice(0, 8) }
                  : {}),
                ...(edCtx.relevantFiles?.length
                  ? {
                      relevantFiles: edCtx.relevantFiles.slice(0, 4).map((rf) => ({
                        path: rf.filePath,
                        language: rf.language,
                        ...(rf.role ? { role: rf.role } : {}),
                        ...(rf.reason ? { reason: rf.reason } : {}),
                        ...(rf.exports?.length ? { exports: rf.exports.slice(0, 12) } : {}),
                        ...(rf.imports?.length ? { imports: rf.imports.slice(0, 12) } : {}),
                        ...(rf.importedBy?.length ? { importedBy: rf.importedBy.slice(0, 10) } : {}),
                        snippet: rf.snippet.slice(0, 2200),
                      })),
                    }
                  : {}),
              }
            : undefined;

        const describeEditorToolStage = (
          ev: EditorEvent,
          idx: number,
          total: number,
        ): string => {
          const suffix = total > 1 ? ` (${idx + 1}/${total})` : "";
          switch (ev.type) {
            case "create_project":
              return `Creating project ${ev.name}${suffix}…`;
            case "open_project":
              return `Opening project ${ev.name ?? ""}${suffix}…`;
            case "list_files":
              return `Reviewing project files${suffix}…`;
            case "search_files":
              return `Searching project for "${ev.query.slice(0, 32)}"${suffix}…`;
            case "create_file":
              return `Creating ${ev.path}${suffix}…`;
            case "read_file":
              return `Reading ${ev.path}${suffix}…`;
            case "edit_file":
              return `Updating ${ev.path}${suffix}…`;
            case "rename_file":
              return `Renaming ${ev.oldPath}${suffix}…`;
            case "delete_file":
              return `Preparing deletion of ${ev.path}${suffix}…`;
            case "save_file":
              return `Saving ${ev.path ?? "changes"}${suffix}…`;
            case "open_file":
              return `Opening ${ev.path}${suffix}…`;
            case "propose_edits":
              return `Applying ${ev.changes.length} file change${ev.changes.length === 1 ? "" : "s"}${suffix}…`;
            default:
              return `Preparing editor action${suffix}…`;
          }
        };

        const runId = resumeFromState?.runId ?? crypto.randomUUID();
        const initialEdCtx = editorHooks?.getEditorContext?.(
          prompt.content,
          resumeFromState?.projectId ?? undefined,
        );
        const toolSession: {
          projectId: string | null;
          createdProjectId: string | null;
          idempotencyKey: string;
        } = {
          projectId: resumeFromState?.projectId ?? initialEdCtx?.projectId ?? null,
          createdProjectId: resumeFromState?.createdProjectId ?? null,
          idempotencyKey: `${runId}:create_project`,
        };
        const initialFilesSnap =
          toolSession.projectId && editorHooks?.getProjectFilesSnapshot
            ? editorHooks.getProjectFilesSnapshot(toolSession.projectId)
            : [];
        const baseRevisions: Record<string, { revision: number; contentHash: string }> =
          resumeFromState?.baseRevisions
            ? { ...resumeFromState.baseRevisions }
            : Object.fromEntries(
                initialFilesSnap
                  .filter((f) => f.kind === "file")
                  .map((f) => [f.path, { revision: f.revision, contentHash: f.contentHash }]),
              );
        let runState = resumeFromState
          ? transitionAgentPhase(
              { ...resumeFromState, terminalStatus: null, terminalReason: null },
              "observe",
            )
          : createAgentRunState({
              runId,
              userId,
              conversationId: id,
              promptId: prompt.id,
              projectId: toolSession.projectId,
              prompt: prompt.content,
              maxSteps: MAX_TOOL_LOOP_STEPS,
              baseRevisions,
            });
        const activeRunRecord = activeRunRef.current.get(id);
        if (activeRunRecord) {
          activeRunRecord.runState = runState;
          activeRunRecord.doProjectId = toolSession.projectId;
          activeRunRecord.doRunId = runId;
        }
        const serializedEditorContext = buildSerializedEditorContext(initialEdCtx);
        const runToolLoop = Boolean(codingWorkspace && editorHooks?.executeEditorToolEvent);
        const reportVisible = (status: Progress) => {
          if (!runToolLoop || !status.content) {
            report(status);
            return;
          }
          const clean = stripToolBlocksForDisplay(status.content, { keepResultCards: true });
          report({ ...status, content: clean });
        };

        // Authoritative unified path: durable PiHarness DO (`/api/editor/agent`).
        // Only falls back to legacy client tool loop if the Worker DO binding is unconfigured (e.g. non-CF dev).
        const isCloudUuid = (v?: string | null) =>
          Boolean(v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v));
        if (
          codingWorkspace &&
          fileIds.length === 0 &&
          (!toolSession.projectId || isCloudUuid(toolSession.projectId)) &&
          !resumeFromState
        ) {
          try {
            const doOutcome = await runCodingAgentStream(
              userId,
              {
                runId,
                conversationId: id,
                ...(toolSession.projectId && isCloudUuid(toolSession.projectId)
                  ? { projectId: toolSession.projectId }
                  : {}),
                prompt: prompt.content,
                ...(initialEdCtx?.projectName ? { projectName: initialEdCtx.projectName } : {}),
                ...(initialEdCtx?.activeFilePath ? { activeFilePath: initialEdCtx.activeFilePath } : {}),
                ...(initialEdCtx?.projectSummary ? { projectSummary: initialEdCtx.projectSummary } : {}),
              },
              signal,
              reportVisible,
              {
                onProjectResolved: (resolvedPid) => {
                  toolSession.projectId = resolvedPid;
                  const entry = activeRunRef.current.get(id);
                  if (entry) entry.doProjectId = resolvedPid;
                },
              },
            );
            if (signal.aborted) return;
            const unifiedText = [doOutcome.summary, doOutcome.text]
              .filter(Boolean)
              .join("\n\n")
              .trim();
            if (unifiedText) {
              await waitForDrain(unifiedText);
              if (signal.aborted) return;
            } else {
              buffer.flush();
            }
            const answer: Message = {
              id: makeId(),
              role: "assistant",
              content: unifiedText || "Coding agent finished with no output.",
              createdAt: Date.now(),
              replyTo: prompt.id,
            };
            delivered = true;
            await update((state) => deliver(state, id, answer, original));
            return;
          } catch (doErr) {
            if (signal.aborted) return;
            const code =
              doErr && typeof doErr === "object" && "code" in doErr
                ? String((doErr as { code?: unknown }).code ?? "")
                : "";
            if (code !== "unconfigured") {
              throw doErr;
            }
          }
        }

        const resumeContinuation = resumeFromState
          ? {
              runId,
              ...(toolSession.projectId ? { projectId: toolSession.projectId } : {}),
              phase: "observe",
              step: Math.max(1, Math.min(MAX_TOOL_LOOP_STEPS, resumeFromState.step || 1)),
              toolResults: formatToolResultsForContinuation(
                resumeFromState.evidence.slice(-12).map((ev) => ({
                  id: ev.id,
                  tool: ev.tool,
                  ok: ev.status === "verified",
                  summary: ev.output ?? `${ev.tool}: ${ev.status}`,
                  ...(ev.projectId ? { projectId: ev.projectId } : {}),
                  ...(ev.files.length === 1 ? { path: ev.files[0] } : {}),
                  ...(ev.files.length > 1 ? { paths: ev.files } : {}),
                  ...(typeof ev.newRevision === "number" ? { revision: ev.newRevision } : {}),
                  ...(ev.persistence === "cloud" || ev.persistence === "local"
                    ? { syncMode: ev.persistence }
                    : {}),
                  ...(ev.error ? { error: ev.error } : {}),
                })),
              ),
              priorToolCalls: resumeFromState.seenSignatures.slice(-48),
              validationErrors: [
                "Resuming from interrupted checkpoint. Do NOT repeat completed operations — continue only remaining work and verify results.",
              ],
            }
          : undefined;

        let generated = await generateText(
          userId,
          {
            kind: resolvedMode ?? current?.mode ?? mode,
            prompt: prompt.content,
            conversation: id,
            promptId: prompt.id,
            files: fileIds,
            structured: false,
            automatic: false,
            model: selectedModel,
            ...(serializedEditorContext
              ? { clientContext: { editorContext: serializedEditorContext } }
              : {}),
            ...(resumeContinuation && resumeContinuation.toolResults.length > 0
              ? { toolContinuation: resumeContinuation }
              : {}),
          },
          signal,
          reportVisible,
          { sessionId: crypto.randomUUID() },
        );

        if (signal.aborted) return;

        // Bounded Agent-to-Code Editor orchestration loop (lifecycle, validation,
        // idempotency, evidence log, checkpoints, loop detection & honest summaries)
        if (runToolLoop && editorHooks?.executeEditorToolEvent) {
          const seenSignatures = new Set<string>();
          const priorToolCalls: string[] = [];
          const verifiedCards: string[] = [];
          let lastProse = stripToolBlocksForDisplay(generated, { keepResultCards: false });
          let sawMalformed = false;
          let continuationInterruptedNote = "";
          const overflowNotes: string[] = [];

          for (let step = 1; step <= MAX_TOOL_LOOP_STEPS; step++) {
            runState = { ...runState, step };
            const extracted = extractEditorToolBlocks(generated);
            const validationErrors: string[] = [];
            if (extracted.hadMalformedBlock || extracted.hadIncompleteFence) {
              sawMalformed = true;
              for (const me of extracted.malformedErrors.slice(0, 4)) {
                validationErrors.push(me.reason);
              }
            }
            if (extracted.overflowCount > 0) {
              const preview = extracted.overflowCalls
                .slice(0, 6)
                .map(describeOverflowEvent)
                .join(", ");
              overflowNotes.push(
                `${extracted.overflowCount} additional action(s) deferred to stay within the per-step safety limit (${preview}${extracted.overflowCount > 6 ? ", …" : ""}). Reply **continue** to run them next.`,
              );
            }

            const freshCalls: EditorEvent[] = [];
            const rejectedStepResults: EditorToolExecutionResult[] = [];
            for (const ev of extracted.calls) {
              const check = validateToolCallForRun(runState, ev);
              const sig = computeToolCallSignature(ev);
              if (!check.ok && check.code !== "requires_approval") {
                const reason = check.reason ?? `Validation failed for ${ev.type}.`;
                validationErrors.push(reason);
                runState = recordToolEvidence(runState, {
                  id: `blocked-${Date.now().toString(36)}-${freshCalls.length}`,
                  idempotencyKey: computeOperationIdempotencyKey(runId, ev),
                  step,
                  phase: runState.phase,
                  tool: ev.type,
                  status: "blocked",
                  projectId: runState.projectId,
                  files: "path" in ev && typeof ev.path === "string" ? [ev.path] : [],
                  persistence: "none",
                  error: reason,
                });
                rejectedStepResults.push({
                  id: `blocked-${Date.now().toString(36)}`,
                  tool: ev.type,
                  ok: false,
                  summary: reason,
                  error: reason,
                });
                continue;
              }
              if (seenSignatures.has(sig)) continue;
              seenSignatures.add(sig);
              priorToolCalls.push(sig);
              runState = {
                ...runState,
                seenSignatures: [...runState.seenSignatures, sig].slice(-64),
              };
              freshCalls.push(ev);
            }

            // If model emitted ONLY malformed blocks (no valid calls), allow bounded self-correction retry!
            if (
              freshCalls.length === 0 &&
              validationErrors.length > 0 &&
              runState.validationRetries < runState.maxValidationRetries &&
              step < MAX_TOOL_LOOP_STEPS
            ) {
              runState = { ...runState, validationRetries: runState.validationRetries + 1 };
              const refreshedEdCtx = buildSerializedEditorContext(
                editorHooks.getEditorContext?.(prompt.content, toolSession.projectId),
              );
              report({ stage: "Correcting editor action format…", content: "" });
              try {
                generated = await generateText(
                  userId,
                  {
                    kind: resolvedMode ?? current?.mode ?? mode,
                    prompt: prompt.content,
                    conversation: id,
                    promptId: prompt.id,
                    files: fileIds,
                    structured: false,
                    automatic: false,
                    model: selectedModel,
                    ...(refreshedEdCtx
                      ? { clientContext: { editorContext: refreshedEdCtx } }
                      : {}),
                    toolContinuation: {
                      runId,
                      phase: "diagnose",
                      step,
                      toolResults: formatToolResultsForContinuation(
                        rejectedStepResults.length > 0
                          ? rejectedStepResults
                          : [
                              {
                                id: `val-${step}`,
                                tool: "validation",
                                ok: false,
                                summary: validationErrors.join(" | ").slice(0, 380),
                                error: validationErrors.join(" | ").slice(0, 380),
                              },
                            ],
                      ),
                      priorToolCalls: priorToolCalls.slice(-48),
                      validationErrors: validationErrors.slice(0, 6),
                    },
                  },
                  signal,
                  reportVisible,
                  { sessionId: crypto.randomUUID() },
                );
                continue;
              } catch (valErr) {
                if (signal.aborted) return;
                continuationInterruptedNote =
                  valErr instanceof Error ? valErr.message : "Validation retry interrupted.";
                break;
              }
            }

            if (freshCalls.length === 0) {
              const hasFailures = runState.evidence.some(
                (e) => e.status === "failed" || e.status === "blocked",
              );
              runState = finalizeAgentRun(
                runState,
                hasFailures ? "blocked" : "completed",
                hasFailures ? "One or more operations failed or were blocked." : undefined,
              );
              break;
            }

            runState = transitionAgentPhase(
              runState,
              freshCalls.every((c) => c.type === "list_files" || c.type === "search_files" || c.type === "read_file")
                ? "inspect"
                : freshCalls.every((c) => c.type === "run_file" || c.type === "run_tests")
                  ? "verify"
                  : "execute",
            );

            const stepResults: EditorToolExecutionResult[] = [...rejectedStepResults];
            let awaitingApproval = false;
            let projectCreationFailed = false;
            for (let i = 0; i < freshCalls.length; i++) {
              if (signal.aborted) {
                runState = finalizeAgentRun(runState, "cancelled", "Stopped by user.");
                await idbPutAgentRunCheckpoint(id, await createRunCheckpoint(runState));
                return;
              }
              const ev = freshCalls[i]!;
              const idempotencyKey = computeOperationIdempotencyKey(runId, ev);
              // Skip already-completed idempotent operation on resume/retry
              if (runState.completedIdempotencyKeys.includes(idempotencyKey)) {
                continue;
              }
              // Halt dependent file operations if create_project failed in this same step
              if (projectCreationFailed && ev.type !== "create_project" && ev.type !== "open_project") {
                const reason = "Skipped because project creation failed earlier in this step.";
                runState = recordToolEvidence(runState, {
                  id: `skip-${Date.now().toString(36)}-${i}`,
                  idempotencyKey,
                  step,
                  phase: runState.phase,
                  tool: ev.type,
                  status: "skipped",
                  projectId: runState.projectId,
                  files: "path" in ev && typeof ev.path === "string" ? [ev.path] : [],
                  persistence: "none",
                  error: reason,
                });
                stepResults.push({
                  id: `skip-${i}`,
                  tool: ev.type,
                  ok: false,
                  summary: reason,
                  error: reason,
                });
                continue;
              }
              report({
                stage: describeEditorToolStage(ev, i, freshCalls.length),
                content: "",
              });
              const tStart = Date.now();
              const execOut = await editorHooks.executeEditorToolEvent(ev, toolSession);
              const durationMs = Date.now() - tStart;
              runState = recordToolEvidence(
                runState,
                evidenceFromToolResult(runState, ev, execOut.result, {
                  idempotencyKey,
                  durationMs,
                }),
              );
              const runEntry = activeRunRef.current.get(id);
              if (runEntry) runEntry.runState = runState;
              stepResults.push(execOut.result);
              if (ev.type === "create_project" && !execOut.result.ok) {
                projectCreationFailed = true;
              }
              if (execOut.cardMarkdown) {
                verifiedCards.push(execOut.cardMarkdown);
                if (runEntry) runEntry.verifiedCards = [...verifiedCards];
              }
              if (execOut.result.requiresApproval) {
                awaitingApproval = true;
              }
              // Persist checkpoint after every tool call so refresh/interrupt never loses evidence
              await idbPutAgentRunCheckpoint(id, await createRunCheckpoint(runState));
            }

            if (awaitingApproval || signal.aborted) {
              if (awaitingApproval) {
                runState = finalizeAgentRun(
                  runState,
                  "awaiting_approval",
                  "Waiting for user approval in Diff Review panel.",
                );
                lastProse = [
                  lastProse,
                  "Some changes require your review and approval in the **Diff Review** panel before they are applied.",
                ]
                  .filter(Boolean)
                  .join("\n\n");
              } else {
                runState = finalizeAgentRun(runState, "cancelled", "Stopped by user.");
              }
              break;
            }

            if (runState.consecutiveFailures >= runState.maxConsecutiveFailures) {
              runState = finalizeAgentRun(
                runState,
                "blocked",
                `Stopped after ${runState.consecutiveFailures} consecutive tool failures.`,
              );
              continuationInterruptedNote =
                "Stopped automatically after repeated tool failures. Inspect the error details above before retrying.";
              break;
            }

            if (step === MAX_TOOL_LOOP_STEPS) {
              const completedSummary = stepResults
                .filter((r) => r.ok)
                .map((r) => r.path ?? r.projectName ?? r.tool)
                .slice(0, 8)
                .join(", ");
              const hasFailures = runState.evidence.some(
                (e) => e.status === "failed" || e.status === "blocked",
              );
              runState = finalizeAgentRun(
                runState,
                hasFailures ? "blocked" : "completed",
                `Reached automatic step limit (${MAX_TOOL_LOOP_STEPS}).`,
              );
              continuationInterruptedNote = completedSummary
                ? `Completed step ${step}/${MAX_TOOL_LOOP_STEPS} (${completedSummary}) and reached the per-turn automatic limit. Reply **continue** if additional updates are still needed.`
                : `Reached the maximum automatic tool steps (${MAX_TOOL_LOOP_STEPS}) for this turn. Reply **continue** if you want me to keep going.`;
              break;
            }

            runState = transitionAgentPhase(runState, "observe");

            // Refresh editor context pinned to this turn's project session
            const refreshedEdCtx = buildSerializedEditorContext(
              editorHooks.getEditorContext?.(prompt.content, toolSession.projectId),
            );
            report({ stage: "Reviewing tool results…", content: "" });
            try {
              generated = await generateText(
                userId,
                {
                  kind: resolvedMode ?? current?.mode ?? mode,
                  prompt: prompt.content,
                  conversation: id,
                  promptId: prompt.id,
                  files: fileIds,
                  structured: false,
                  automatic: false,
                  model: selectedModel,
                  ...(refreshedEdCtx
                    ? { clientContext: { editorContext: refreshedEdCtx } }
                    : {}),
                  toolContinuation: {
                    runId,
                    ...(toolSession.projectId ? { projectId: toolSession.projectId } : {}),
                    phase: runState.phase,
                    step,
                    toolResults: formatToolResultsForContinuation(stepResults),
                    priorToolCalls: priorToolCalls.slice(-48),
                    ...(validationErrors.length > 0
                      ? { validationErrors: validationErrors.slice(0, 6) }
                      : {}),
                  },
                },
                signal,
                reportVisible,
                { sessionId: crypto.randomUUID() },
              );
              const nextClean = stripToolBlocksForDisplay(generated, {
                keepResultCards: false,
              });
              if (nextClean) lastProse = nextClean;
            } catch (contErr) {
              if (signal.aborted) return;
              const errMsg =
                contErr instanceof Error
                  ? contErr.message
                  : "Follow-up summary was interrupted.";
              runState = finalizeAgentRun(
                runState,
                "blocked",
                `Follow-up continuation interrupted: ${errMsg}`,
              );
              continuationInterruptedNote = `Verified editor actions above were saved, but follow-up continuation stopped: ${errMsg}`;
              break;
            }
          }

          if (signal.aborted) return;
          if (!runState.terminalStatus) {
            const hasFailures = runState.evidence.some(
              (e) => e.status === "failed" || e.status === "blocked",
            );
            runState = finalizeAgentRun(
              runState,
              hasFailures ? "blocked" : "completed",
            );
          }
          if (runState.evidence.length > 0 && runState.terminalStatus !== "completed") {
            await idbPutAgentRunCheckpoint(id, await createRunCheckpoint(runState));
          } else if (runState.terminalStatus === "completed") {
            await idbDeleteAgentRunCheckpoint(userId, id);
          } else {
            await idbDeleteAgentRunCheckpoint(userId, id);
          }
          void refreshRecoverableRuns();

          // Authoritative evidence-derived summary is placed FIRST when tools ran so
          // model prose can never misrepresent failed/unverified operations as success.
          const evidenceSummary =
            runState.evidence.length > 0 ? buildEvidenceSummary(runState) : "";
          const contradictionNote = detectProseEvidenceContradiction(
            lastProse,
            runState,
          );
          const finalParts = [
            ...(evidenceSummary ? [evidenceSummary] : []),
            ...(contradictionNote ? [`> **${contradictionNote}**`] : []),
            ...(lastProse ? [lastProse] : []),
            ...verifiedCards,
            ...overflowNotes.map((n) => `*${n}*`),
            ...(continuationInterruptedNote ? [`*${continuationInterruptedNote}*`] : []),
            ...(sawMalformed && verifiedCards.length === 0
              ? ["*An incomplete or invalid editor action was skipped safely. Please retry or narrow your request.*"]
              : []),
          ];
          generated =
            finalParts.join("\n\n").trim() ||
            "No valid editor changes were applied. Please clarify which files you want created or updated.";
        }
        if (generated.trim()) {
          await waitForDrain(generated);
          if (signal.aborted) return;
        } else {
          buffer.flush();
        }
        const answer: Message = {
          id: makeId(),
          role: "assistant",
          content: generated,
          createdAt: Date.now(),
          replyTo: prompt.id,
        };
        delivered = true;
        await update((state) => deliver(state, id, answer, original));
      } catch (error) {
        if (!signal.aborted) {
          const bufferedPartial = buffer.stop().trim();
          const streamErrPartial =
            error &&
            typeof error === "object" &&
            "partialContent" in error &&
            typeof (error as { partialContent?: unknown }).partialContent === "string"
              ? (error as { partialContent: string }).partialContent.trim()
              : "";
          const metaPartial = (streamMetaRef.current.get(id)?.content ?? "").trim();
          const rawPartial = [streamErrPartial, bufferedPartial, metaPartial].sort(
            (a, b) => b.length - a.length,
          )[0] ?? "";
          const partial = codingWorkspace
            ? stripToolBlocksForDisplay(rawPartial, { keepResultCards: true })
            : rawPartial;
          const msg = error instanceof Error ? error.message : "Response failed.";
          flash((original ? "Original response preserved. " : "") + msg);
          if (!original) {
            const failureAnswer: Message = {
              id: makeId(),
              role: "assistant",
              content: partial
                ? `${partial}\n\n*Response paused — connection interrupted.*`
                : `Couldn’t complete that response.\n\n${msg}`,
              createdAt: Date.now(),
              replyTo: prompt.id,
            };
            await update((state) => deliver(state, id, failureAnswer), {
              immediate: true,
            });
            delivered = true;
          }
        }
      } finally {
        cancelPendingFrame();
        const activeBuffer = buffersRef.current.get(id);
        if (activeBuffer === buffer) {
          buffer.stop();
          buffersRef.current.delete(id);
        }
        streamMetaRef.current.delete(id);
        activeRunRef.current.delete(id);
        if (codingWorkspace) releaseAgentRunLock(userId, id, tabIdRef.current);
        pending.finish(id, signal);
        if (mounted.current) {
          setStreams((old) => {
            const next = { ...old };
            if (!delivered && old[id]?.site) {
              next[id] = {
                ...old[id],
                stage: signal.aborted ? "Cancelled" : "Failed",
                content: "",
              };
            } else {
              delete next[id];
            }
            return next;
          });
          setBusy((s) => {
            const next = new Set(s);
            next.delete(id);
            return next;
          });
        }
      }
    },
    [current?.mode, mode, update, flash, pending, userId, selectedModel, editorHooks, codingWorkspace, refreshRecoverableRuns],
  );

  const submitting = useRef(false);
  const lastSubmissionRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });

  function handleSend(text = draft.text) {
    const content = text.trim();
    if (!content || submitting.current) return;
    if (current && busy.has(current.id)) return;
    const submissionSig = `${key}:${content}:${draft.files.map((f) => f.name).join(",")}`;
    const nowMs = Date.now();
    if (
      lastSubmissionRef.current.key === submissionSig &&
      nowMs - lastSubmissionRef.current.at < 1500
    ) {
      return;
    }
    if (content.length > MAX_PROMPT_CHARS || draft.files.length > 3)
      return flash(
        `Use at most ${MAX_PROMPT_CHARS.toLocaleString()} characters and three attachments.`,
      );
    if (
      draft.files.some(
        (file) =>
          !file.size ||
          file.size > 65536 ||
          !/^([\p{L}\p{N}_ -]{1,100})\.(txt|csv|md)$/iu.test(file.name),
      )
    )
      return flash(
        "Choose nonempty TXT, MD or CSV files with simple names up to 64 KiB.",
      );
    lastSubmissionRef.current = { key: submissionSig, at: nowMs };
    const lastMessage = current?.messages.at(-1);
    const sameAttachmentNames =
      (lastMessage?.attachments ?? []).join(",") ===
      draft.files.map((f) => f.name).join(",");
    if (
      current &&
      lastMessage?.role === "user" &&
      lastMessage.content.trim() === content &&
      sameAttachmentNames
    ) {
      const signal = pending.begin(current.id);
      if (!signal) return;
      discard(key);
      void generate(current.id, lastMessage, signal, undefined, draft.files);
      return;
    }
    const effectiveMode: Mode = current?.mode ?? mode;
    editorHooks?.onPromptIntent?.(content);
    const id = current?.id ?? makeId();
    const signal = pending.begin(id);
    if (!signal) return;
    submitting.current = true;
    setTimeout(() => {
      submitting.current = false;
    }, 250);
    const prompt: Message = {
      id: makeId(),
      role: "user",
      content,
      createdAt: Date.now(),
      attachments: draft.files.map((f) => f.name),
    };
    const saved = update(
      (s) => addPrompt(s, id, effectiveMode, prompt, !current, codingWorkspace ? CODING_CHAT_PROJECT : undefined),
      { immediate: true },
    );
    select(id);
    discard(key);
    void generate(
      id,
      prompt,
      signal,
      undefined,
      draft.files,
      saved,
      effectiveMode,
    );
  }

  const regenerate = useCallback(
    (response: Message) => {
      if (!current) return;
      const prompt = promptFor(current.messages, response);
      if (!prompt) return flash("The original prompt is unavailable.");
      const signal = pending.begin(current.id);
      if (signal) void generate(current.id, prompt, signal, response);
    },
    [current, pending, flash, generate],
  );

  const retry = useCallback(
    (prompt: Message, editedContent?: string) => {
      if (!current) return;
      const index = current.messages.findIndex((m) => m.id === prompt.id);
      if (index < 0) return;
      const isEdit = typeof editedContent === "string";
      const content = isEdit ? editedContent.trim() : prompt.content;
      if (!content || content.length > MAX_PROMPT_CHARS) return;
      const signal = pending.begin(current.id);
      if (!signal) return;
      if (!isEdit && index === current.messages.length - 1) {
        void generate(current.id, prompt, signal);
        return;
      }
      const replacement = {
        ...prompt,
        content,
        id: makeId(),
        createdAt: Date.now(),
      };
      const saved = update(
        (s) => {
          const latest = s.conversations.find((c) => c.id === current.id);
          if (
            JSON.stringify(latest?.messages) !== JSON.stringify(current.messages)
          )
            return s;
          return {
            ...s,
            conversations: s.conversations.map((c) =>
              c.id === current.id
                ? {
                    ...c,
                    messages: [...c.messages.slice(0, index), replacement],
                    updatedAt: replacement.createdAt,
                  }
                : c,
            ),
          };
        },
        { immediate: true },
      );
      void generate(current.id, replacement, signal, undefined, [], saved);
    },
    [current, pending, generate, update],
  );

  const stop = useCallback(() => {
    if (!current) return;
    const id = current.id;
    const activeBrowser = streamMetaRef.current.get(id)?.browser;
    const buffer = buffersRef.current.get(id);
    const rendered = buffer ? buffer.stop().trim() : "";
    const meta = activeRunRef.current.get(id);
    pending.stop(id);
    if (codingWorkspace && meta?.doRunId && meta?.doProjectId && userId) {
      void cancelCodingAgentRun(userId, {
        runId: meta.doRunId,
        conversationId: id,
        projectId: meta.doProjectId,
      });
    }
    // Synchronize cancellation status with database for active browser tasks.
    if (
      activeBrowser?.taskId &&
      (activeBrowser.status === "running" ||
        activeBrowser.status === "paused" ||
        activeBrowser.status === "awaiting_approval" ||
        activeBrowser.status === "awaiting_user")
    ) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (userId) headers["x-forge-user"] = userId;
      void fetch("/api/browser", {
        method: "POST",
        headers,
        keepalive: true,
        body: JSON.stringify({
          action: "cancel",
          taskId: activeBrowser.taskId,
        }),
      }).catch(() => {});
    }
    const cleanRendered = codingWorkspace
      ? stripToolBlocksForDisplay(rendered, { keepResultCards: true })
      : rendered;
    const savedCards = meta?.verifiedCards?.length ? meta.verifiedCards : [];
    const cancelledSummary = meta?.runState?.evidence?.length
      ? buildEvidenceSummary(finalizeAgentRun(meta.runState, "cancelled", "Stopped by user."))
      : "";
    if (meta?.runState) {
      void createRunCheckpoint(
        finalizeAgentRun(meta.runState, "cancelled", "Stopped by user."),
      ).then((cp) => idbPutAgentRunCheckpoint(id, cp)).then(() => {
        setRecoverableRuns((prev) => prev.filter((r) => r.conversationId !== id));
      });
    }
    const stoppedContent = [cancelledSummary, cleanRendered, ...savedCards]
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (stoppedContent && meta && !meta.original) {
      const partialAnswer: Message = {
        id: makeId(),
        role: "assistant",
        content: stoppedContent,
        createdAt: Date.now(),
        replyTo: meta.promptId,
      };
      void update((state) => deliver(state, id, partialAnswer), {
        immediate: true,
      });
    }
  }, [current, pending, update, userId, codingWorkspace]);

  const resumeRun = useCallback(
    async (conversationId: string) => {
      const entry = recoverableRuns.find((r) => r.conversationId === conversationId);
      if (!entry) return;
      if (isAgentRunLockedByOtherTab(userId, conversationId, tabIdRef.current)) {
        flash("This task is active in another tab. Wait for it to finish before resuming.");
        return;
      }
      const restored = await restoreRunCheckpoint(entry.checkpoint);
      if (!restored.ok) {
        flash(`Cannot resume: ${restored.reason}`);
        await idbDeleteAgentRunCheckpoint(userId, conversationId);
        void refreshRecoverableRuns();
        return;
      }
      const check = canResumeCheckpoint(entry.checkpoint, userId);
      if (!check.resumable) {
        flash(check.reason ?? "Task cannot be resumed.");
        void refreshRecoverableRuns();
        return;
      }
      const targetConv = conversations.find((c) => c.id === conversationId);
      if (!targetConv) {
        flash("Original conversation was not found.");
        return;
      }
      const targetPrompt =
        targetConv.messages.find(
          (m) => m.id === restored.state.promptId && m.role === "user",
        ) ?? targetConv.messages.findLast((m) => m.role === "user");
      if (!targetPrompt) {
        flash("Original prompt is unavailable to resume.");
        return;
      }
      if (restored.state.projectId) {
        const switched = editorHooks?.selectProjectForRecovery?.(
          restored.state.projectId,
        );
        if (switched === false) {
          flash("Original project is inaccessible or was deleted.");
          return;
        }
        const liveFiles =
          editorHooks?.getProjectFilesSnapshot?.(restored.state.projectId) ?? [];
        const targetPaths = Array.from(
          new Set(restored.state.evidence.flatMap((e) => e.files)),
        );
        const manualConflicts = detectManualEditConflicts(
          restored.state,
          liveFiles,
          targetPaths,
        );
        if (manualConflicts.length > 0) {
          flash(
            `Manual edits detected (${manualConflicts[0]}). Review before overwriting.`,
          );
          return;
        }
      }
      select(conversationId);
      const signal = pending.begin(conversationId);
      if (!signal) return;
      void generate(
        conversationId,
        targetPrompt,
        signal,
        undefined,
        [],
        undefined,
        targetConv.mode,
        restored.state,
      );
    },
    [
      recoverableRuns,
      userId,
      flash,
      refreshRecoverableRuns,
      conversations,
      editorHooks,
      select,
      pending,
      generate,
    ],
  );

  const retryRun = useCallback(
    async (conversationId: string) => {
      const targetConv = conversations.find((c) => c.id === conversationId);
      if (!targetConv) return;
      const lastPrompt = targetConv.messages.findLast((m) => m.role === "user");
      if (!lastPrompt) return;
      await idbDeleteAgentRunCheckpoint(userId, conversationId);
      void refreshRecoverableRuns();
      select(conversationId);
      const signal = pending.begin(conversationId);
      if (!signal) return;
      void generate(
        conversationId,
        lastPrompt,
        signal,
        undefined,
        [],
        undefined,
        targetConv.mode,
      );
    },
    [conversations, userId, refreshRecoverableRuns, select, pending, generate],
  );

  const cancelRecoverableRun = useCallback(
    async (conversationId: string) => {
      const entry = recoverableRuns.find((r) => r.conversationId === conversationId);
      if (entry) {
        const cancelled = finalizeAgentRun(
          entry.checkpoint.state,
          "cancelled",
          "Cancelled by user.",
        );
        await idbPutAgentRunCheckpoint(
          conversationId,
          await createRunCheckpoint(cancelled),
        );
      } else {
        await idbDeleteAgentRunCheckpoint(userId, conversationId);
      }
      releaseAgentRunLock(userId, conversationId, tabIdRef.current);
      setRecoverableRuns((prev) =>
        prev.filter((r) => r.conversationId !== conversationId),
      );
      flash("Task cancelled. It will not resume automatically.");
    },
    [recoverableRuns, userId, flash],
  );

  const clearDrafts = useCallback(() => setDrafts(new Map()), []);

  return {
    progress: current ? streams[current.id] : undefined,
    stop,
    retry,
    selectedModel,
    draft,
    edit,
    discard,
    clearDrafts,
    handleSend,
    regenerate,
    recoverableRuns,
    resumeRun,
    retryRun,
    cancelRecoverableRun,
    busy: !!current && busy.has(current.id),
    notice,
    flash,
  };
}
export type Chat = ReturnType<typeof useConversations>;
