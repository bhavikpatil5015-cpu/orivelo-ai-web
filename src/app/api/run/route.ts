import { bloodValidateText } from "@/lib/blood/runtime";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { checkResearchAccess } from "@/server/research";
import { verify } from "@/server/verification";
import { identity } from "@/server/auth";
import {
  body,
  checkDistributedRateLimit,
  route,
  Problem,
  privateHeaders,
} from "@/server/security";
import { database, checked } from "@/server/database";
import { readConversationForRun } from "@/server/conversations";
import {
  complete,
  context,
  sanitizeErrorMessage,
  type Turn,
} from "@/server/intelligence";
import { job, orchestrate } from "@/server/agent";
import { documentText } from "@/server/files";
import {
  reserve,
  finish,
  heartbeatTask,
  checkSearchQuota,
  recordSearchUsage,
} from "@/server/usage";
import { logDiagnosticEvent } from "@/server/diagnostics";
import {
  executeWithRouteFallback,
  getActiveModelCatalog,
  planServerRoute,
  sanitizeRouteEventPayload,
} from "@/server/route-engine";
import { isFreeOnlyMode } from "@/server/providers";
import {
  evaluateAutomationSuggestion,
  formatScheduleLabel,
  isAutomationCreationPrompt,
  isAutomationPrompt,
  parseAutomationManagementCommand,
  parseAutomationPrompt,
} from "@/lib/automations";
import {
  createAutomation,
  handleAutomationChatCommand,
} from "@/server/automations/orchestrator";
import {
  checkAccountWideWorkersAiQuota,
  isWorkersAiAvailable,
  recordUsageRecord,
} from "@/server/workers-ai";
import { type VerifiedToolStatus } from "@/lib/system-context";
import {
  verifyClaimedEditorMutations,
  verifyClaimedTestRuns,
} from "@/server/editor";

export const POST = route(async (req) => {
  const { id, client } = await identity(req);
  // Allow up to 160 KiB JSON so multi-byte UTF-8 prompts up to 48K chars reach
  // our byte-aware context budget check instead of failing with a raw HTTP 413.
  const input = await body(req, job, 160 * 1024);
  const promptEncoded = new TextEncoder().encode(input.prompt);
  const promptBytes = promptEncoded.length;
  const promptValidation = bloodValidateText(promptEncoded, 62_000, {
    rejectEmpty: true,
    rejectControlChars: true,
  });
  if (promptValidation.tooLarge || promptBytes > 62_000) {
    throw new Problem(
      413,
      "This message exceeds the safe UTF-8 size limit for the free Qwen context window. Split it into smaller parts and retry.",
      { code: "prompt_too_large" },
    );
  }
  if (promptValidation.empty || promptValidation.hasControlChars) {
    throw new Problem(400, "Message contains invalid characters or is empty.", {
      code: "invalid_prompt",
    });
  }
  const autoCommand =
    !input.structured && input.files.length === 0
      ? parseAutomationManagementCommand(input.prompt)
      : null;
  const wantsAutomationCreate =
    !autoCommand && isAutomationCreationPrompt(input.prompt);
  const wantsAutomation =
    Boolean(autoCommand) ||
    wantsAutomationCreate ||
    isAutomationPrompt(input.prompt);
  const isFastAutomationPath =
    wantsAutomation && !input.structured && input.files.length === 0;
  const freeOnly = isFreeOnlyMode();
  // Overlap independent pre-inference checks (indexed single-conversation fetch,
  // distributed burst rate limit, and only for AI turns: catalog/binding/quota)
  // instead of deserializing all 500 conversations or running AI checks on
  // deterministic automation commands.
  const [loadedRun, activeCatalog, workersAiReady, rl] = await Promise.all([
    readConversationForRun(client, id, input.conversation),
    isFastAutomationPath
      ? Promise.resolve(null)
      : getActiveModelCatalog(freeOnly, req.signal),
    isFastAutomationPath ? Promise.resolve(false) : isWorkersAiAvailable(),
    checkDistributedRateLimit("run", id, 20, 60),
    freeOnly && !isFastAutomationPath
      ? checkAccountWideWorkersAiQuota(Date.now(), freeOnly).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many requests. Please wait ${rl.retryAfterSeconds}s and try again.`,
      {
        code: "rate_limit",
        scope: "burst",
        retryAfterSeconds: rl.retryAfterSeconds,
      },
    );
  }
  const chat = loadedRun.conversation;
  const runPrefs = loadedRun.preferences;
  const index = chat?.messages.findIndex(
    (m) =>
      m.id === input.promptId &&
      m.role === "user" &&
      m.content.trim() === input.prompt,
  );
  if (!chat || index === undefined || index < 0 || chat.mode !== input.kind) {
    throw new Problem(409, "Save the conversation before retrying.");
  }

  let projectLabel = "";
  let history: Turn[] = [];
  if (runPrefs.shareContext !== false) {
    projectLabel = chat.project ?? "";
    // Byte-aware history budget inside the free Workers AI input window
    // (24K est tokens = ~72 KB JSON). Gives English chats up to 48K chars
    // while preventing Indic/CJK/Arabic (3 bytes/char) from hitting HTTP 413.
    const edCtx = input.clientContext?.editorContext;
    const editorBytesReserve =
      (edCtx ? new TextEncoder().encode(JSON.stringify(edCtx)).length : 0) +
      (input.toolContinuation
        ? new TextEncoder().encode(JSON.stringify(input.toolContinuation)).length
        : 0);
    const attachmentBytesReserve = (input.files.length ? 30_000 : 0) + editorBytesReserve;
    const availableHistoryBytes = Math.max(
      0,
      68_000 - promptBytes - 6_000 - attachmentBytesReserve,
    );
    const historyBudget = Math.max(
      0,
      Math.min(48_000, availableHistoryBytes),
    );
    history =
      availableHistoryBytes > 0
        ? context(
            chat.messages.slice(0, index),
            historyBudget,
            input.prompt,
            availableHistoryBytes,
          )
        : [];
  }

  let historyChars = 0;
  for (const turn of history) historyChars += turn.content.length + 24;
  const catalogModels = activeCatalog?.models ?? [];
  const edCtxForRoute = input.clientContext?.editorContext;
  const routePlanInitial = await planServerRoute(
    {
      prompt: input.prompt,
      hasFiles: input.files.length > 0,
      hasActiveProject: Boolean(edCtxForRoute?.projectId || edCtxForRoute?.codingWorkspace),
      conversationMode: input.kind,
      conversationTurns: history.length,
      estimatedHistoryTokens: Math.ceil(historyChars / 3.5),
      structuredOutput: input.structured,
      freeOnly,
    },
    { catalog: catalogModels, signal: req.signal },
  );
  const routeDecision = routePlanInitial.decision;
  const toolStatus: VerifiedToolStatus = {
    tavilyConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
    browserEnabled: process.env.ORIVELO_BROWSER_FREE === "1",
    supabaseConfigured: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()),
  };
  const pipeline = orchestrate(input, history, {
    classification: routeDecision.classification,
    toolStatus,
    preferredLanguage: runPrefs.language,
    userId: id,
  });
  if (!wantsAutomation) {
    checkResearchAccess(pipeline.web);
  }

  if (!wantsAutomation && !pipeline.web && !workersAiReady) {
    throw new Problem(503, "Workers AI binding (AI) unavailable.", {
      code: "unconfigured",
    });
  }

  const hasFreeRouteModel = Boolean(routeDecision.selectedModel);
  const key = input.request;

  // Fast deterministic chat-to-automation path: zero unnecessary AI invocation.
  if (isFastAutomationPath) {
    let cardPayload: Record<string, unknown>;
    let introLine = "";
    if (autoCommand) {
      try {
        const res = await handleAutomationChatCommand(
          id,
          autoCommand,
          AbortSignal.any([req.signal, AbortSignal.timeout(45_000)]),
        );
        introLine = res.introLine;
        cardPayload = res.cardPayload;
      } catch (err) {
        const msg = err instanceof Problem ? err.message : "Could not update automation right now.";
        cardPayload = {
          state: "error",
          name: autoCommand.type === "list" ? "Automations" : autoCommand.query,
          error: msg,
        };
        introLine = `Could not complete automation request: ${msg}`;
      }
    } else {
      const parsed = parseAutomationPrompt(
        input.prompt,
        input.clientContext?.timezone ?? "UTC",
      );
      const scheduleLabel = formatScheduleLabel(
        parsed.draft.triggerType,
        parsed.draft.scheduleConfig,
        parsed.draft.timezone,
      );
      if (!parsed.needsConfirmation && parsed.confidence === "high") {
        try {
          const created = await createAutomation(id, {
            ...parsed.draft,
            conversationId: input.conversation,
            status: "active",
          });
          cardPayload = {
            state: "created",
            id: created.automation.id,
            name: created.automation.name,
            templateId: created.automation.template_id,
            status: created.automation.status,
            triggerType: created.automation.trigger_type,
            scheduleLabel,
            timezone: created.automation.timezone,
            nextRunAt: created.automation.next_run_at,
            targetUrl: created.automation.event_conditions?.url ?? created.automation.target_ref?.url ?? null,
            requiresAi: Boolean(created.automation.permissions?.allowAiInference),
            draft: null,
          };
          introLine = `Created and activated **${created.automation.name}** (${scheduleLabel}).`;
        } catch (err) {
          const msg = err instanceof Problem ? err.message : "Could not save automation right now.";
          cardPayload = {
            state: "error",
            name: parsed.draft.name,
            scheduleLabel,
            error: msg,
            draft: parsed.draft,
          };
          introLine = `Could not activate automation: ${msg}`;
        }
      } else {
        cardPayload = {
          state: "awaiting_confirmation",
          name: parsed.draft.name,
          templateId: parsed.draft.templateId ?? null,
          status: "paused",
          triggerType: parsed.draft.triggerType,
          scheduleLabel,
          timezone: parsed.draft.timezone,
          ambiguousFields: parsed.ambiguousFields,
          sensitivePermissions: parsed.sensitivePermissions,
          requiresAi: Boolean(parsed.draft.permissions?.allowAiInference),
          draft: parsed.draft,
        };
        const needsMeridiem = parsed.ambiguousFields.includes("schedule.meridiem");
        const needsTask = parsed.ambiguousFields.includes("task");
        const needsUrl = parsed.ambiguousFields.includes("eventConditions.url");
        if (needsMeridiem || needsTask || needsUrl) {
          const missing: string[] = [];
          if (needsMeridiem) missing.push("whether this is AM or PM");
          if (needsTask) missing.push("what task or reminder you want to set");
          if (needsUrl) missing.push("which website URL to monitor");
          introLine = `Please clarify ${missing.join(" and ")} before activating **${parsed.draft.name}** (${scheduleLabel}).`;
        } else {
          introLine = `Review and confirm this automation before activation: **${parsed.draft.name}**.`;
        }
      }
    }

    const markdown = `${introLine}\n\n\`\`\`orivelo-automation\n${JSON.stringify(cardPayload)}\n\`\`\``;
    const autoStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        const emit = (payload: object) =>
          controller.enqueue(
            enc.encode("data: " + JSON.stringify({ sessionId: key, timestamp: Date.now(), ...payload }) + "\n\n"),
          );
        emit({ seq: 1, event: "task_started", stage: "Configuring automation", capabilities: pipeline.internalPlan.capabilities });
        emit({ seq: 2, delta: markdown });
        emit({ seq: 3, event: "task_completed", done: true });
        controller.close();
      },
    });
    return new Response(autoStream, {
      headers: {
        ...privateHeaders,
        "Cache-Control": "private, no-store, no-transform",
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
      },
    });
  }

  await reserve(id, key, input.kind);

  const cancel = new AbortController();
  const signal = AbortSignal.any([
    req.signal,
    cancel.signal,
    AbortSignal.timeout(150000),
  ]);
  const db = database();
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancel.abort();
    },
    start(controller) {
      let closed = false;
      let seq = 0;
      void processJob();
      async function processJob() {
        function send(event: object) {
          if (closed || cancel.signal.aborted || req.signal.aborted) return;
          try {
            seq += 1;
            controller.enqueue(
              encoder.encode(
                "data: " +
                  JSON.stringify({
                    seq,
                    sessionId: key,
                    timestamp: Date.now(),
                    ...event,
                  }) +
                  "\n\n",
              ),
            );
          } catch {
            closed = true;
          }
        }
        const runStartedAt = Date.now();
        const heartbeat = setInterval(() => {
          if (!signal.aborted) {
            send({ heartbeat: true });
            void heartbeatTask(id, key);
          }
        }, 15000);
        try {
          const routeDiag = sanitizeRouteEventPayload(routeDecision);
          send({
            event: "task_started",
            stage: "Task started",
            capabilities: pipeline.internalPlan.capabilities,
            route: {
              category: routeDiag.category,
              pipeline: routeDiag.pipeline,
              selectedModel: routeDiag.selectedModel,
            },
          });
          if (history.length > 0) {
            send({
              event: "context_retrieved",
              stage: "Context retrieved",
              turns: history.length,
            });
          }
          if (input.files.length) send({ stage: "Reading attachments" });
          const docs = await Promise.all(
            input.files.map(async (file) =>
              (await documentText(client, id, file)).slice(
                0,
                Math.floor(10000 / input.files.length),
              ),
            ),
          );
          const result = await pipeline.run(
            JSON.stringify([id, input.conversation]),
            docs,
            [runPrefs.language, runPrefs.instructions, projectLabel]
              .filter(Boolean)
              .join(". "),
            signal,
            send,
            Boolean(workersAiReady),
            async (label, messages, last, step, proposal, verifiedResearch) => {
              send({ stage: label, step });
              const base = { user_id: id, task_id: key, step };
              const stageAssignment = routeDecision.workflowStages[step];
              const stageModel =
                stageAssignment?.model ?? routeDecision.selectedModel;
              const useRouteFallback = Boolean(hasFreeRouteModel && stageModel);
              const enableThinking =
                routeDecision.classification.complexity === "high" &&
                (routeDecision.classification.category === "reasoning" ||
                  routeDecision.classification.category === "math");
              let usedProvider = stageModel?.provider ?? "cloudflare-workers-ai";
              let usedModelId = stageModel?.id ?? DEFAULT_WORKERS_AI_MODEL;
              let partialUsage: {
                input: number | null;
                output: number | null;
                estimatedInput: number;
                estimatedOutput: number;
              } | null = null;
              let stageUsageRecorded = false;
              let streamedLength = 0;
              let firstTokenAt: number | null = null;
              const liveStream = last && !input.structured;
              const onDelta = liveStream
                ? (chunk: string) => {
                    if (!chunk) return;
                    if (firstTokenAt === null) firstTokenAt = Date.now();
                    streamedLength += chunk.length;
                    send({ delta: chunk });
                  }
                : () => {};
              const stageStartedAt = Date.now();
              let answer: Awaited<ReturnType<typeof complete>>;
              try {
                answer = useRouteFallback
                  ? await (async () => {
                      const fbOut = await executeWithRouteFallback({
                        initialModel: stageModel!,
                        classification: routeDecision.classification,
                        catalog: catalogModels,
                        signal,
                        freeOnly,
                        maxFallbacks: 0,
                        run: (model) =>
                          complete(
                            messages,
                            signal,
                            onDelta,
                            input.structured && last,
                            id,
                            model.id,
                            {
                              taskCategory: routeDecision.classification.category,
                              onUsage: (u) => {
                                partialUsage = u;
                              },
                              ...(enableThinking
                                ? { enableThinking: true, reasoningEffort: "low" as const }
                                : {}),
                            },
                          ),
                      });
                      usedProvider = fbOut.modelUsed.provider;
                      usedModelId = fbOut.modelUsed.id;
                      return fbOut.result;
                    })()
                  : await complete(
                      messages,
                      signal,
                      onDelta,
                      input.structured && last,
                      id,
                      DEFAULT_WORKERS_AI_MODEL,
                      {
                        taskCategory: routeDecision.classification.category,
                        onUsage: (u) => {
                          partialUsage = u;
                        },
                        ...(enableThinking
                          ? { enableThinking: true, reasoningEffort: "low" as const }
                          : {}),
                      },
                    );
              } catch (stageErr) {
                const u = partialUsage as {
                  input: number | null;
                  output: number | null;
                  estimatedInput: number;
                  estimatedOutput: number;
                } | null;
                if (u && !stageUsageRecorded) {
                  stageUsageRecorded = true;
                  await recordUsageRecord({
                    ...base,
                    input_tokens: typeof u.input === "number" ? u.input : u.estimatedInput,
                    output_tokens: typeof u.output === "number" ? u.output : u.estimatedOutput,
                    provider: usedProvider,
                    model_id: usedModelId,
                  }).catch(() => {});
                }
                // A visible partial answer is useful; resetting it and retrying
                // the whole turn can erase or duplicate it. Verification failures
                // below still reset unsafe/unverified output.
                if (streamedLength > 0 && !signal.aborted) {
                  throw new Problem(502, "Generation interrupted. Partial response preserved.", {
                    code: "partial_stream_interrupted",
                  });
                }
                throw stageErr;
              }
              const resolvedIn =
                typeof answer.input === "number"
                  ? answer.input
                  : typeof answer.estimatedInput === "number"
                    ? answer.estimatedInput
                    : null;
              const resolvedOut =
                typeof answer.output === "number"
                  ? answer.output
                  : typeof answer.estimatedOutput === "number"
                    ? answer.estimatedOutput
                    : null;
              stageUsageRecorded = true;
              checked(
                await recordUsageRecord({
                  ...base,
                  input_tokens: resolvedIn,
                  output_tokens: resolvedOut,
                  provider: usedProvider,
                  model_id: usedModelId,
                }),
              );
              logDiagnosticEvent("info", {
                scope: "run",
                event: "stage_usage",
                requestId: key,
                provider: usedProvider,
                model: usedModelId,
                durationMs: Date.now() - stageStartedAt,
                ttftMs: firstTokenAt === null ? null : firstTokenAt - runStartedAt,
                inputTokens: answer.input,
                outputTokens: answer.output,
                estimatedInputTokens: answer.estimatedInput ?? null,
                estimatedOutputTokens: answer.estimatedOutput ?? null,
              });
              signal.throwIfAborted();
              // Zero-trust: NEVER trust client-reported ok=true to bypass verification.
              // Confirm claimed cloud mutations directly against PostgreSQL via RLS.
              const allowVerifiedEditorClaims = await verifyClaimedEditorMutations(
                client,
                id,
                input.toolContinuation,
                edCtxForRoute?.projectId,
              );
              const allowVerifiedTestClaims = await verifyClaimedTestRuns(
                client,
                id,
                input.toolContinuation,
                edCtxForRoute?.projectId,
              );
              let validated: string;
              try {
                validated = verify(
                  answer.text,
                  input.structured && last,
                  last ? proposal : undefined,
                  verifiedResearch || allowVerifiedEditorClaims || allowVerifiedTestClaims
                    ? {
                        allowSearchMentions: Boolean(verifiedResearch),
                        allowBrowserMentions: Boolean(
                          verifiedResearch && pipeline.useAutonomousBrowserFlow,
                        ),
                        allowVerifiedEditorClaims,
                        allowVerifiedTestClaims,
                      }
                    : undefined,
                );
              } catch (verifyErr) {
                if (streamedLength > 0) send({ reset: true });
                throw verifyErr;
              }
              if (input.kind !== "assistant") {
                checked(
                  await db
                    .from("agent_execution_events")
                    .insert({ ...base, label, result: validated }),
                );
              }
              if (last) {
                if (!liveStream) {
                  send({ delta: validated });
                } else if (streamedLength === 0) {
                  send({ delta: validated });
                } else if (validated.startsWith(answer.text) && validated.length > answer.text.length) {
                  send({ delta: validated.slice(answer.text.length) });
                } else if (validated !== answer.text) {
                  send({ reset: true });
                  send({ delta: validated });
                }
              }
              return validated;
            },
            pipeline.web
              ? {
                  check: () => checkSearchQuota(id),
                  record: () => recordSearchUsage(id, key),
                }
              : undefined,
          );
          signal.throwIfAborted();
          if (result) send({ delta: result });
          // Non-intrusive post-answer suggestion: only after primary answer completes,
          // at most one compact draft card, never activates without user consent.
          if (
            !input.structured &&
            input.files.length === 0 &&
            !input.toolContinuation &&
            !input.clientContext?.editorContext?.codingWorkspace
          ) {
            const suggestion = evaluateAutomationSuggestion(input.prompt, {
              timezone: input.clientContext?.timezone ?? "UTC",
              disabled: Boolean(input.clientContext?.disableAutomationSuggestions),
            });
            if (suggestion) {
              const sugPayload = {
                state: "suggestion",
                name: suggestion.title,
                reason: suggestion.reason,
                fingerprint: suggestion.fingerprint,
                templateId: suggestion.templateId,
                scheduleLabel: suggestion.scheduleLabel,
                requiresAi: Boolean(suggestion.draft.permissions?.allowAiInference),
                draft: suggestion.draft,
              };
              send({
                delta: `\n\n\`\`\`orivelo-automation\n${JSON.stringify(sugPayload)}\n\`\`\``,
              });
            }
          }
          await finish(id, key, "done");
          logDiagnosticEvent("info", {
            scope: "run",
            event: "completed",
            requestId: key,
            kind: input.kind,
            durationMs: Date.now() - runStartedAt,
          });
          send({ event: "task_completed", done: true });
        } catch (err) {
          const stopped = cancel.signal.aborted || req.signal.aborted;
          logDiagnosticEvent(stopped ? "warn" : "error", {
            scope: "run",
            event: stopped ? "cancelled" : "failed",
            requestId: key,
            kind: input.kind,
            durationMs: Date.now() - runStartedAt,
            aborted: signal.aborted,
            status: err instanceof Problem ? err.status : null,
            errorCode: err instanceof Problem ? (err.code ?? null) : null,
            errorCategory: err instanceof Error ? err.name : "UnknownError",
          });
          console.error("[orivelo:run] failed", {
            requestId: key,
            kind: input.kind,
            stopped,
            detail: sanitizeErrorMessage(err),
          });
          await finish(id, key, stopped ? "cancelled" : "failed").catch(
            () => {},
          );
          send({
            event: stopped ? "task_cancelled" : "task_failed",
            error: signal.aborted
              ? "Generation timed out or was stopped."
              : err instanceof Problem
                ? err.message
                : "Generation failed. Please retry.",
            ...(err instanceof Problem && err.code ? { code: err.code } : {}),
            ...(err instanceof Problem && err.scope ? { scope: err.scope } : {}),
            ...(err instanceof Problem && err.resetsAt
              ? { resetsAt: err.resetsAt }
              : {}),
          });
        } finally {
          clearInterval(heartbeat);
          if (!closed && !cancel.signal.aborted) {
            closed = true;
            try {
              controller.close();
            } catch {
              /* Controller may already be closed after client disconnect. */
            }
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      ...privateHeaders,
      "Cache-Control": "private, no-store, no-transform",
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
});
