import { z } from "zod";
import { identity } from "@/server/auth";
import { finish, reserve } from "@/server/usage";
import { recordUsageRecord } from "@/server/workers-ai";
import { logDiagnosticEvent } from "@/server/diagnostics";
import { body, Problem, route } from "@/server/security";
import {
  globalRuntimeSessions,
} from "@/lib/engine/session-manager";
import {
  appendDurableEvent,
  replayDurableEvents,
  saveDurableCheckpoint,
} from "@/server/runtime-store";
import {
  executeWithRouteFallback,
  getActiveModelCatalog,
  getRouteDiagnostics,
  planServerRoute,
} from "@/server/route-engine";
import { globalToolBridge } from "@/server/tool-bridge";
import {
  complete,
  type ToolDefinition,
  type Turn,
} from "@/server/intelligence";
import { isFreeOnlyMode } from "@/server/providers";
import { parseStructuredActions } from "@/lib/sandbox/structured-actions";
import {
  LINUX_ACTION_INSTRUCTIONS, LINUX_TOOL_NAMES, linuxToolSchemas,
  parseLinuxStructuredActions,
} from "@/lib/linux-actions";
import { buildOriveloSystemPrompt } from "@/lib/system-context";
import { MODEL_TURN_STREAM, streamModelTurn } from "@/lib/model-turn-stream";

const turnMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().max(120_000),
  tool_call_id: z.string().max(160).optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string().max(160),
        type: z.literal("function"),
        function: z.object({
          name: z.string().max(100),
          arguments: z.string().max(262_144),
        }),
      }),
    )
    .max(20)
    .optional(),
});

const toolDefSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().max(100),
    description: z.string().max(800),
    parameters: z.record(z.string(), z.unknown()),
  }),
});

const actionSchema = z.object({
  action: z.enum(["cancel", "checkpoint", "resume", "tool_result", "sandbox_model_turn"]),
  nativeActions: z.boolean().optional(),
  runtimeTarget: z.enum(["linux", "browser"]).optional(),
  sessionId: z.uuid(),
  turnId: z.uuid().optional(),
  label: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1).max(300).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  toolResult: z.unknown().optional(),
  messages: z.array(turnMessageSchema).max(40).optional(),
  tools: z.array(toolDefSchema).max(20).optional(),
  model: z.string().trim().min(3).max(160).optional(),
  prompt: z.string().max(12_000).optional(),
  timezone: z.string().max(80).optional(),
  lastSeq: z.number().int().nonnegative().optional(),
});

/**
 * GET /api/runtime
 * - Without query params: returns authenticated runtime health snapshot.
 * - With `?sessionId=<uuid>&lastSeq=<n>`: replays missed monotonic events for
 *   SSE reconnection and Worker isolate recovery.
 */
export const GET = route(async (req) => {
  const { id, client } = await identity(req);
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId");
  if (!sessionId) {
    return {
      ok: true,
      health: globalRuntimeSessions.health(),
      linux: {
        provider: "orivelo-linux",
        mode: "browser-wasm",
        persistence: "opfs-chunked",
      },
      route: getRouteDiagnostics(),
      toolBridge: globalToolBridge.stats(),
      timestamp: Date.now(),
    };
  }
  const parsed = z.uuid().safeParse(sessionId);
  if (!parsed.success) throw new Problem(400, "Invalid sessionId.");
  const lastSeqRaw = Number(url.searchParams.get("lastSeq") ?? "0");
  const lastSeq = Number.isFinite(lastSeqRaw) && lastSeqRaw >= 0 ? Math.floor(lastSeqRaw) : 0;
  const replay = await replayDurableEvents(client, id, parsed.data, lastSeq);
  return {
    ok: true,
    sessionId: parsed.data,
    lastSeq,
    ...replay,
  };
});

/**
 * POST /api/runtime
 * Explicit session control: cancel, save checkpoint, or resume/replay.
 */
export const POST = route(async (req) => {
  const { id, client } = await identity(req);
  const input = await body(req, actionSchema);

  if (input.action === "cancel") {
    const local = globalRuntimeSessions.getSession(input.sessionId);
    if (local && local.userId !== id) {
      throw new Problem(403, "Session access denied.");
    }
    const cancelled = globalRuntimeSessions.cancelSession(
      input.sessionId,
      input.reason ?? "Cancelled by user",
    );
    globalToolBridge.cancelSession(
      input.sessionId,
      input.reason ?? "Cancelled by user",
    );
    await finish(id, input.sessionId, "cancelled").catch(() => undefined);
    const appended = await appendDurableEvent(
      client,
      input.sessionId,
      "task_cancelled",
      {
        message: input.reason ?? "Cancelled by user",
        idempotencyKey: `cancel:${input.sessionId}`,
      },
    );
    return { ok: true, cancelled, ...appended };
  }

  if (input.action === "tool_result") {
    const resolved = globalToolBridge.resolveResult(id, input.toolResult);
    if (!resolved.ok) {
      throw new Problem(resolved.status, resolved.message);
    }
    return { ok: true, message: resolved.message, sessionId: input.sessionId };
  }

  if (input.action === "sandbox_model_turn") {
    if (!input.messages?.length) {
      throw new Problem(400, "messages are required for sandbox_model_turn.");
    }
    const baseMessages = input.messages as Turn[];
    const deadline = AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]);
    const runTurn = async (signal: AbortSignal) => {
      const freeOnly = isFreeOnlyMode();
      const activeCatalog = await getActiveModelCatalog(freeOnly, signal);
      const routePlan = await planServerRoute(
        {
          prompt: input.prompt ?? baseMessages.at(-1)?.content ?? "Build web app",
          freeOnly,
        },
        { catalog: activeCatalog.models, signal: signal },
      );
      const requested = input.model
        ? activeCatalog.models.find(
            (m) => m.id === input.model && m.status === "available",
          )
        : undefined;
      const initialModel =
        requested ?? routePlan.decision.selectedModel ?? activeCatalog.models[0];
      if (!initialModel) {
        throw new Problem(
          503,
          "No authorized free model is currently available. Verify the Workers AI binding (AI).",
        );
      }
      const native = input.nativeActions && input.runtimeTarget === "linux";
      const tools: ToolDefinition[] = native ? LINUX_TOOL_NAMES.map(name => ({
        type: "function" as const,
        function: {
          name, description: "Workspace operation: " + name.replaceAll("_", " "),
          parameters: z.toJSONSchema(linuxToolSchemas[name], { io: "input", unrepresentable: "any" }),
        },
      })) : (input.tools ?? []) as ToolDefinition[];
      const awarenessPrompt = buildOriveloSystemPrompt({
        mode: "cloud-agent",
        prompt: input.prompt ?? baseMessages.at(-1)?.content ?? "",
        timezone: input.timezone,
        tools: {
          tavilyConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
          browserEnabled: process.env.ORIVELO_BROWSER_FREE === "1",
          supabaseConfigured: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()),
          codeGraphAvailable: true,
          selfHealAvailable: true,
          ideAvailable: true,
        },
        textOnlyTurn: false,
      });
      const useLinux = input.runtimeTarget !== "browser";
      const hasAwareness = baseMessages.some(
        (m) => m.role === "system" && m.content.includes("Verified platform status:"),
      );
      const messages: Turn[] = hasAwareness
        ? baseMessages
        : [
            {
              role: "system",
              content: native ? awarenessPrompt + "\nUse native functions for workspace operations. Make one complete change at a time. Respect the pending file list. Never claim tests without results. Static websites need only files and preview_url. Never emit XML actions when functions are available."
                : useLinux
                ? `${awarenessPrompt}\n\n${LINUX_ACTION_INSTRUCTIONS}`
                : awarenessPrompt,
            },
            ...baseMessages,
          ];
      const turnStartedAt = Date.now();
      const turnRequestId = input.turnId ?? crypto.randomUUID();
      signal.throwIfAborted();
      // Track Agent iterations separately (`agent_turn`) from top-level user requests.
      await reserve(id, turnRequestId, "agent_turn", {
        parentTaskId: input.sessionId,
      });
      let consumedOnFailure: {
        input: number | null;
        output: number | null;
        estimatedInput: number;
        estimatedOutput: number;
        estimatedNeurons: number;
      } | null = null;
      let turnOutcome: {
        result: Awaited<ReturnType<typeof complete>>;
        modelUsed: { id: string; provider: string };
        fallbacksUsed: number;
      };
      try {
        turnOutcome = await executeWithRouteFallback({
          initialModel,
          classification: {
            ...routePlan.decision.classification,
            requiresTools: false,
          },
          catalog: activeCatalog.models,
          signal,
          freeOnly,
          maxFallbacks: 0,
          toolCallAttempted: false,
          run: (model) =>
            complete(
              messages,
              signal,
              () => {},
              false,
              id,
              model.id,
              {
                taskCategory: routePlan.decision.classification.category,
                actionTurn: useLinux,
                onUsage: (u) => {
                  consumedOnFailure = u;
                },
                ...(model.capabilities.tools && tools.length > 0
                  ? { tools, toolChoice: "auto" as const }
                  : {}),
              },
            ),
        });
      } catch (err) {
        const failedStatus = signal.aborted ? "cancelled" : "failed";
        await finish(id, turnRequestId, failedStatus).catch(() => undefined);
        const partial = consumedOnFailure as {
          input: number | null;
          output: number | null;
          estimatedInput: number;
          estimatedOutput: number;
          estimatedNeurons: number;
        } | null;
        if (partial) {
          await recordUsageRecord({
            user_id: id,
            task_id: turnRequestId,
            step: 0,
            input_tokens: typeof partial.input === "number" ? partial.input : partial.estimatedInput,
            output_tokens: typeof partial.output === "number" ? partial.output : partial.estimatedOutput,
            provider: initialModel.provider,
            model_id: initialModel.id,
          }).catch(() => {});
        }
        logDiagnosticEvent(signal.aborted ? "warn" : "error", {
          scope: "runtime",
          event: "sandbox_model_turn_failed",
          requestId: turnRequestId,
          sessionId: input.sessionId,
          provider: initialModel.provider,
          model: initialModel.id,
          durationMs: Date.now() - turnStartedAt,
          aborted: signal.aborted,
          status: err instanceof Problem ? err.status : null,
          errorCode: err instanceof Problem ? (err.code ?? null) : null,
          estimatedNeurons: partial?.estimatedNeurons ?? null,
        });
        throw err;
      }
      const { result, modelUsed, fallbacksUsed } = turnOutcome;
      await finish(id, turnRequestId, "done").catch(() => undefined);
      try {
        await recordUsageRecord({
          user_id: id,
          task_id: turnRequestId,
          step: 0,
          input_tokens:
            typeof result.input === "number"
              ? result.input
              : typeof result.estimatedInput === "number"
                ? result.estimatedInput
                : null,
          output_tokens:
            typeof result.output === "number"
              ? result.output
              : typeof result.estimatedOutput === "number"
                ? result.estimatedOutput
                : null,
          provider: modelUsed.provider,
          model_id: modelUsed.id,
        });
      } catch {
        console.warn("[orivelo:runtime] usage_record_insert_failed");
      }
      const parsed = useLinux
        ? parseLinuxStructuredActions(result.text ?? "", messages.length)
        : parseStructuredActions(result.text ?? "", messages.length);
      const structuredToolCalls = parsed.actions.map((a) => ({
        id: a.id,
        type: "function" as const,
        function: {
          name: a.tool,
          arguments: JSON.stringify(a.input),
        },
      }));
      const finalToolCalls =
        result.toolCalls && result.toolCalls.length > 0
          ? result.toolCalls
          : structuredToolCalls;
      logDiagnosticEvent("info", {
        scope: "runtime",
        event: "sandbox_model_turn",
        requestId: turnRequestId,
        sessionId: input.sessionId,
        provider: modelUsed.provider,
        model: modelUsed.id,
        durationMs: Date.now() - turnStartedAt,
        inputTokens: result.input,
        outputTokens: result.output,
        estimatedInputTokens: result.estimatedInput ?? null,
        estimatedOutputTokens: result.estimatedOutput ?? null,
        toolCalls: finalToolCalls.length,
        partial: Boolean(result.partial),
      });
      return {
        ok: true,
        sessionId: input.sessionId,
        turnId: turnRequestId,
        provider: modelUsed.provider,
        modelUsed: modelUsed.id,
        catalogSource: activeCatalog.source,
        fallbacksUsed,
        text: result.partial || parsed.errors.length ? parsed.cleanText : parsed.cleanText || (structuredToolCalls.length ? "" : result.text) || "",
        toolCalls: finalToolCalls,
        actionErrors: [...parsed.errors, ...(result.partial ? ["Output reached the token limit. Continue with one complete action per turn."] : [])],
        usage: { input: result.input, output: result.output },
      };
    };
    if (req.headers.get("Accept")?.includes(MODEL_TURN_STREAM)) {
      return streamModelTurn(deadline, runTurn, (err) =>
        err instanceof Problem
          ? {
              error: err.message,
              status: err.status,
              ...(err.code ? { code: err.code } : {}),
              ...(err.scope ? { scope: err.scope } : {}),
              ...(err.resetsAt ? { resetsAt: err.resetsAt } : {}),
              ...(typeof err.retryAfterSeconds === "number"
                ? { retryAfterSeconds: Math.ceil(err.retryAfterSeconds) }
                : {}),
            }
          : deadline.aborted
            ? { error: "Model runtime timed out or was disconnected. Your saved files are preserved.", status: 504, code: "timeout" }
            : { error: "Model runtime unavailable. Please try again.", status: 503, code: "service_unavailable" },
      );
    }
    return runTurn(deadline);
  }

  if (input.action === "checkpoint") {
    const local = globalRuntimeSessions.getSession(input.sessionId);
    if (local && local.userId !== id) {
      throw new Problem(403, "Session access denied.");
    }
    const saved = await saveDurableCheckpoint(
      client,
      input.sessionId,
      input.label ?? "Manual checkpoint",
      input.payload ?? {},
    );
    return { ...saved, sessionId: input.sessionId };
  }

  const replay = await replayDurableEvents(
    client,
    id,
    input.sessionId,
    input.lastSeq ?? 0,
  );
  return { ok: true, sessionId: input.sessionId, ...replay };
});
