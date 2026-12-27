import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { checkResearchAccess } from "@/server/research";
import { verify } from "@/server/verification";
import { identity } from "@/server/auth";
import { body, route, Problem, privateHeaders } from "@/server/security";
import { database, checked } from "@/server/database";
import { readWorkspace } from "@/server/conversations";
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
  appendDurableEvent,
  ensureDurableSession,
  saveDurableCheckpoint,
} from "@/server/runtime-store";
import { globalRuntimeSessions } from "@/lib/engine/session-manager";
import {
  executeWithRouteFallback,
  getActiveModelCatalog,
  planServerRoute,
  sanitizeRouteEventPayload,
} from "@/server/route-engine";
import { isFreeOnlyMode } from "@/server/providers";
import { isWorkersAiAvailable, recordUsageRecord } from "@/server/workers-ai";
import { type VerifiedToolStatus } from "@/lib/system-context";
import { globalToolBridge } from "@/server/tool-bridge";
export const POST = route(async (req) => {
  const { id, client } = await identity(req);
  const input = await body(req, job);
  if (
    ((input.kind === "team" || input.kind === "workflow") && !input.approved) ||
    (input.kind === "workflow" && !input.steps.length)
  )
    throw new Problem(400, "Approve a valid execution plan first.");
  if (
    (input.kind === "assistant" || input.kind === "agent") &&
    !input.conversation
  )
    throw new Problem(400, "A saved conversation is required.");
  if (input.kind === "team" || input.kind === "workflow") {
    if (!input.project) throw new Problem(400, "A saved project is required.");
    const project = checked(
      await client
        .from(
          input.kind === "team" ? "dev_team_projects" : "automation_workflows",
        )
        .select("title,body")
        .eq("user_id", id)
        .eq("id", input.project)
        .maybeSingle(),
    );
    if (!project) throw new Problem(404, "Project unavailable.");
    input.prompt = [project.title, project.body.brief, project.body.assignments]
      .filter(Boolean)
      .join("\n");
    input.steps = project.body.steps ?? [];
  }
  job.parse(input);
  const { state } = await readWorkspace(client, id);
  let projectLabel = "";
  let history: Turn[] = [];
  if (input.conversation) {
    const chat = state.conversations.find((c) => c.id === input.conversation);
    const index = chat?.messages.findIndex(
      (m) =>
        m.id === input.promptId &&
        m.role === "user" &&
        m.content.trim() === input.prompt,
    );
    if (!chat || index === undefined || index < 0 || chat.mode !== input.kind)
      throw new Problem(409, "Save the conversation before retrying.");
    if (state.shareContext !== false) projectLabel = chat.project ?? "";
    if (state.shareContext !== false)
      history = context(chat.messages.slice(0, index), 8000, input.prompt);
  }
  const freeOnly = isFreeOnlyMode();
  const activeCatalog = await getActiveModelCatalog(freeOnly, req.signal);
  const routePlanInitial = await planServerRoute(
    {
      prompt: input.prompt,
      hasFiles: input.files.length > 0,
      hasActiveProject: Boolean(input.project),
      conversationTurns: history.length,
      estimatedHistoryTokens: Math.ceil(JSON.stringify(history).length / 3.5),
      structuredOutput: input.structured,
      freeOnly,
    },
    { catalog: activeCatalog.models, signal: req.signal },
  );
  const routeDecision = routePlanInitial.decision;
  const toolStatus: VerifiedToolStatus = {
    tavilyConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
    browserEnabled: process.env.ORIVELO_BROWSER_FREE === "1",
    supabaseConfigured: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()),
    codeGraphAvailable: true,
    selfHealAvailable: true,
    ideAvailable: true,
    activeProjectName: input.clientContext?.projectName ?? null,
    activeProjectFileCount: input.clientContext?.projectFileCount ?? 0,
    ideViewOpen: input.clientContext?.ideViewOpen,
  };
  const pipeline = orchestrate(input, history, {
    classification: routeDecision.classification,
    toolStatus,
  });
  checkResearchAccess(pipeline.web);
  const workersAiReady = pipeline.web ? false : await isWorkersAiAvailable();
  if (!pipeline.web && !workersAiReady) throw new Problem(503, "Workers AI binding (AI) unavailable.");
  const hasFreeRouteModel = Boolean(routeDecision.selectedModel);
  const requestId = input.request;
  console.info("[orivelo:run] request_validated", {
    requestId,
    requestedKind: input.kind,
    kind: routeDecision.executionPipeline,
    selectedPipeline: routeDecision.executionPipeline,
    classifiedIntent: routeDecision.classification.category,
    category: routeDecision.classification.category,
    complexity: routeDecision.classification.complexity,
    pipeline: routeDecision.executionPipeline,
    engine: routeDecision.executionEngine,
    selectedModel: routeDecision.selectedModel?.id ?? null,
    catalogSource: activeCatalog.source,
    catalogCount: activeCatalog.models.length,
    workersAiConfigured: workersAiReady,
    sandboxCapable: Boolean(input.sandboxCapable),
    routingOverheadMs: routeDecision.routingOverheadMs,
    provider: pipeline.web
      ? "research"
      : "cloudflare-workers-ai",
    hasConversation: Boolean(input.conversation),
    fileCount: input.files.length,
    structured: input.structured,
  });
  if (workersAiReady && (input.kind === "team" || input.kind === "workflow"))
    throw new Problem(
      503,
      "Free-tier providers support interactive Assistant and Agent requests. Dev Team and automation execution require a separately approved runtime.",
    );
  const db = database(),
    key = input.request;
  console.info("[orivelo:run] workspace_loaded", {
    requestId: key,
    historyTurns: history.length,
  });
  await reserve(id, key, input.kind);
  console.info("[orivelo:run] usage_reserved", {
    requestId: key,
    kind: input.kind,
  });
  const cancel = new AbortController();
  const signal = AbortSignal.any([
    req.signal,
    cancel.signal,
    AbortSignal.timeout(150000),
  ]);
  const sessionSummary = await ensureDurableSession(
    client,
    id,
    key,
    "orivelo",
    input.project,
    key,
  );
  const localSession = globalRuntimeSessions.getSession(key);
  const combinedSignal = localSession
    ? AbortSignal.any([signal, localSession.controller.signal])
    : signal;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancel.abort();
      globalToolBridge.cancelSession(key, "Client disconnected");
      globalRuntimeSessions.cancelSession(key, "Client disconnected");
    },
    start(controller) {
      let closed = false;
      let seq = sessionSummary.lastSeq;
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
                    engine: "orivelo",
                    persistenceMode: sessionSummary.persistenceMode,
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
          if (!combinedSignal.aborted) {
            send({ heartbeat: true });
            void heartbeatTask(id, key);
          }
        }, 15000);
        try {
          send({
            event: "task_started",
            stage: "Task started",
            capabilities: pipeline.internalPlan.capabilities,
            roles: pipeline.internalPlan.roles,
          });
          const routeDiag = sanitizeRouteEventPayload(routeDecision);
          send({ event: "routing_started", route: { routeId: routeDiag.routeId } });
          send({
            event: "intent_classified",
            route: {
              category: routeDiag.category,
              complexity: routeDiag.complexity,
              requiresTools: routeDiag.requiresTools,
              requiresVision: routeDiag.requiresVision,
            },
          });
          send({
            event: "model_selected",
            route: {
              selectedModel: routeDiag.selectedModel,
              selectedLabel: routeDiag.selectedLabel,
              excludedCount: routeDiag.excludedCount,
              routingOverheadMs: routeDiag.routingOverheadMs,
            },
          });
          send({
            event: "pipeline_selected",
            route: {
              pipeline: routeDiag.pipeline,
              engine: routeDiag.engine,
              workflowStages: routeDiag.workflowStages,
            },
          });
          send({
            event: "runtime_initialized",
            engine: "orivelo",
          });
          void appendDurableEvent(client, key, "task_started", {
            message: "Task started",
            data: {
              kind: input.kind,
              capabilities: pipeline.internalPlan.capabilities,
              route: routeDiag,
            },
            idempotencyKey: `start:${key}`,
          }).catch(() => {});
          if (history.length > 0) {
            send({
              event: "context_retrieved",
              stage: "Context retrieved",
              turns: history.length,
            });
          }
          if(input.files.length) send({ stage: "Reading attachments" });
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
              [state.language, state.instructions, projectLabel]
                .filter(Boolean)
                .join(". "),
              combinedSignal,
              send,
              Boolean(workersAiReady),
              async (label, messages, last, step, proposal) => {
                console.info("[orivelo:run] stage_start", {
                  requestId: key,
                  step,
                  stage: label,
                });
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
                let usedProvider =
                  stageModel?.provider ?? "cloudflare-workers-ai";
                let usedModelId =
                  stageModel?.id ?? DEFAULT_WORKERS_AI_MODEL;
                let partialUsage: {
                  input: number | null;
                  output: number | null;
                  estimatedInput: number;
                  estimatedOutput: number;
                } | null = null;
                let stageUsageRecorded = false;
                const stageStartedAt = Date.now();
                let answer: Awaited<ReturnType<typeof complete>>;
                try {
                  answer = useRouteFallback
                    ? await (async () => {
                        const fbOut = await executeWithRouteFallback({
                          initialModel: stageModel!,
                          classification: routeDecision.classification,
                          catalog: activeCatalog.models,
                          signal: combinedSignal,
                          freeOnly,
                          maxFallbacks: 0,
                          onFallback: (fb) => {
                            send({
                              event: "model_fallback",
                              route: fb,
                            });
                          },
                          run: (model) =>
                            complete(
                              messages,
                              combinedSignal,
                              () => {},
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
                        combinedSignal,
                        () => {},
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
                  // Record actual/estimated provider tokens consumed before failure or abort.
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
                  inputTokens: answer.input,
                  outputTokens: answer.output,
                  estimatedInputTokens: answer.estimatedInput ?? null,
                  estimatedOutputTokens: answer.estimatedOutput ?? null,
                });
                combinedSignal.throwIfAborted();
                send({ event: "validation_started", stage: "Validating response" });
                const validated = verify(
                  answer.text,
                  input.structured && last,
                  last ? proposal : undefined,
                );
                if (input.kind !== "assistant")
                  checked(
                    await db
                      .from("agent_execution_events")
                      .insert({ ...base, label, result: validated }),
                  );
                console.info("[orivelo:run] stage_done", {
                  requestId: key,
                  step,
                  stage: label,
                });
                if (last) send({ delta: validated });
                return validated;
              },
              pipeline.web
                ? {
                    check: () => checkSearchQuota(id),
                    record: () => recordSearchUsage(id, key),
                  }
                : undefined,
            );
          combinedSignal.throwIfAborted();
          if (result) send({ delta: result });
          await finish(id, key, "done");
          void saveDurableCheckpoint(client, key, "Run completed", {
            kind: input.kind,
            seq,
          }).catch(() => {});
          void appendDurableEvent(client, key, "task_completed", {
            message: "Completed",
            idempotencyKey: `done:${key}`,
          }).catch(() => {});
          logDiagnosticEvent("info", {
            scope: "run",
            event: "completed",
            requestId: key,
            kind: input.kind,
            durationMs: Date.now() - runStartedAt,
          });
          send({ event: "task_completed", done: true });
        } catch (err) {
          const stopped =
            cancel.signal.aborted ||
            req.signal.aborted ||
            Boolean(localSession?.controller.signal.aborted);
          logDiagnosticEvent(stopped ? "warn" : "error", {
            scope: "run",
            event: stopped ? "cancelled" : "failed",
            requestId: key,
            kind: input.kind,
            durationMs: Date.now() - runStartedAt,
            aborted: combinedSignal.aborted,
            status: err instanceof Problem ? err.status : null,
            errorCode: err instanceof Problem ? (err.code ?? null) : null,
            errorCategory: err instanceof Error ? err.name : "UnknownError",
          });
          console.error("[orivelo:run] failed", {
            requestId: key,
            kind: input.kind,
            stopped,
            aborted: combinedSignal.aborted,
            isProblem: err instanceof Problem,
            status: err instanceof Problem ? err.status : null,
            errorName: err instanceof Error ? err.name : "UnknownError",
            detail: sanitizeErrorMessage(err),
          });
          await finish(id, key, stopped ? "cancelled" : "failed").catch(
            () => {},
          );
          void appendDurableEvent(
            client,
            key,
            stopped ? "task_cancelled" : "task_failed",
            {
              message: sanitizeErrorMessage(err),
              idempotencyKey: `${stopped ? "cancel" : "fail"}:${key}`,
            },
          ).catch(() => {});
          send({
            event: stopped ? "task_cancelled" : "task_failed",
            error: combinedSignal.aborted
              ? "Generation timed out or was stopped."
              : err instanceof Problem
                ? err.message
                : "Generation failed. Please retry.",
            ...(err instanceof Problem && err.code ? { code: err.code } : {}),
            ...(err instanceof Problem && err.scope ? { scope: err.scope } : {}),
            ...(err instanceof Problem && err.resetsAt ? { resetsAt: err.resetsAt } : {}),
          });
        } finally {
          clearInterval(heartbeat);
          globalToolBridge.cancelSession(key, "Run finished");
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
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
});
