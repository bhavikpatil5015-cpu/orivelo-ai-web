import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import {
  classifyFileKind,
  isSafeAttachmentFilename,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
} from "@/lib/file-intelligence";
import { makeId } from "@/lib/workspace";
import { useCallback, useEffect, useRef, useState } from "react";
import { generateText, upload, type Progress } from "@/lib/orivelo-service";
import { AdaptiveStreamBuffer } from "@/lib/stream-buffer";
import {
  MAX_PROMPT_CHARS,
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
) {
  const [streams, setStreams] = useState<Record<string, ChatProgress>>({});
  const [selectedModel, setSelectedModel] = useState(DEFAULT_WORKERS_AI_MODEL);
  const [pending] = useState(() => new Pending());
  const buffersRef = useRef<Map<string, AdaptiveStreamBuffer>>(new Map());
  const streamMetaRef = useRef<Map<string, ChatProgress>>(new Map());
  const activeRunRef = useRef<
    Map<
      string,
      {
        promptId: string;
        original?: Message;
      }
    >
  >(new Map());
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const [notice, setNotice] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  const key = draftKey(current?.id ?? null, mode);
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
    ) {
      setBusy((s) => new Set(s).add(id));
      let delivered = false;
      activeRunRef.current.set(id, { promptId: prompt.id, original });
      const initialMeta: ChatProgress = {
        stage: "Thinking…",
        content: "",
        promptId: prompt.id,
        replacingId: original?.id,
      };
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
            currentMeta.lifecycle !== nextMeta.lifecycle ||
            currentMeta.toolCall?.callId !== nextMeta.toolCall?.callId ||
            currentMeta.toolCall?.status !== nextMeta.toolCall?.status ||
            currentMeta.pendingApproval?.approvalId !== nextMeta.pendingApproval?.approvalId ||
            (currentMeta.plan?.length ?? 0) !== (nextMeta.plan?.length ?? 0) ||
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

        const generated = await generateText(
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
          },
          signal,
          report,
          { sessionId: crypto.randomUUID() },
        );

        if (signal.aborted) return;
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
          const partial =
            [streamErrPartial, bufferedPartial, metaPartial].sort(
              (a, b) => b.length - a.length,
            )[0] ?? "";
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
    [current?.mode, mode, update, flash, pending, userId, selectedModel],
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
      draft.files.some((file) => {
        if (!file.size || !isSafeAttachmentFilename(file.name)) return true;
        const kind = classifyFileKind(file.name);
        const cap =
          kind === "image"
            ? MAX_IMAGE_BYTES
            : kind === "pdf" || kind === "docx" || kind === "xlsx"
              ? MAX_DOCUMENT_BYTES
              : MAX_TEXT_FILE_BYTES;
        return file.size > cap;
      })
    )
      return flash(
        "Choose supported PDF, DOCX, XLSX, CSV, JSON, MD, code, or image files within size limits.",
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
      (s) => addPrompt(s, id, effectiveMode, prompt, !current),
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
      let applied = false;
      const saved = update(
        (s) => {
          const latest = s.conversations.find((c) => c.id === current.id);
          if (
            JSON.stringify(latest?.messages) !== JSON.stringify(current.messages)
          )
            return s;
          applied = true;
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
      if (!applied && current.messages.length > 0) {
        pending.finish(current.id, signal);
        flash("Conversation changed before retry. Please retry again.");
        return;
      }
      void generate(current.id, replacement, signal, undefined, [], saved);
    },
    [current, pending, generate, update, flash],
  );

  const stop = useCallback(() => {
    if (!current) return;
    const id = current.id;
    const activeBrowser = streamMetaRef.current.get(id)?.browser;
    const buffer = buffersRef.current.get(id);
    const rendered = buffer ? buffer.stop().trim() : "";
    const meta = activeRunRef.current.get(id);
    pending.stop(id);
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
    if (rendered && meta && !meta.original) {
      const partialAnswer: Message = {
        id: makeId(),
        role: "assistant",
        content: rendered,
        createdAt: Date.now(),
        replyTo: meta.promptId,
      };
      void update((state) => deliver(state, id, partialAnswer), {
        immediate: true,
      });
    }
  }, [current, pending, update, userId]);

  const clearDrafts = useCallback(() => setDrafts(new Map()), []);

  return {
    progress: current ? streams[current.id] : undefined,
    stop,
    retry,
    selectedModel,
    setSelectedModel,
    draft,
    edit,
    discard,
    clearDrafts,
    handleSend,
    regenerate,
    busy: !!current && busy.has(current.id),
    notice,
    flash,
  };
}
export type Chat = ReturnType<typeof useConversations>;
