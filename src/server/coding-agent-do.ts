/**
 * Orivelo AI — Cloudflare Durable Object Coding Agent (`OriveloCodingAgentDO`)
 *
 * Hosts Cloudflare Agents SDK `PiHarness` + `Lifecycle` on free-tier SQLite DO storage.
 * - Single persistent tool registry & metered provider proxy delegating to transient
 *   per-turn authenticated runtime state (never stale across wake/reuse!).
 * - Zero secrets persisted: Supabase JWT is accepted strictly in-memory for the active
 *   request, used to build a per-turn RLS client, never logged, and cleared in `finally`.
 * - Durable cancellation tombstones in SQLite: cancelled operations NEVER auto-restart.
 * - Uses `instrument(...)` so Pi schedules alarms via `onWake` and hibernates when idle.
 */

import { DurableObject, type DurableObjectState, type DurableObjectStorage } from "cloudflare:workers";
import { createClient } from "@supabase/supabase-js";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createAssistantMessageEventStream,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_MODELS, isVerifiedFreeModel } from "../lib/models.ts";
import {
  buildCodingAgentEvidenceSummary,
  buildCodingAgentSystemPrompt,
  classifyTerminalStatus,
  CODING_AGENT_MAX_RETRIES,
  CODING_AGENT_MAX_TURNS,
  CODING_AGENT_RETRY_BASE_DELAY_MS,
  type CodingAgentStatus,
} from "./pi-coding-runtime.ts";
import {
  createPiEditorTools,
  type EditorClient,
  type PiEditorToolEvidence,
} from "./pi-editor-tools.ts";
import {
  createMeteredPiProvider,
  ORIVELO_PI_API,
  ORIVELO_PI_PROVIDER_ID,
} from "./pi-metered-provider.ts";
import type { WorkersAiBinding } from "./workers-ai.ts";

export interface CodingAgentDOEnv {
  AI?: WorkersAiBinding;
  ORIVELO_BLOOD_WASM?: string;
  SUPABASE_SECRET_KEY?: string;
  NEXT_PUBLIC_SUPABASE_URL?: string;
  ORIVELO_CF_AI_MAX_DAILY_NEURONS?: string;
  ORIVELO_CF_AI_MAX_DAILY_REQUESTS?: string;
}

export interface DurableRunRecord {
  runId: string;
  userId: string;
  conversationId: string;
  projectId: string;
  status: CodingAgentStatus;
  reason: string | null;
  cancelled: boolean;
  evidenceJson: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
}

interface ActiveTurnRuntime {
  tools: ReturnType<typeof createPiEditorTools>;
  provider: ReturnType<typeof createMeteredPiProvider>;
  evidence: PiEditorToolEvidence[];
  runId: string;
  userId: string;
  conversationId: string;
  projectId: string;
}

const textOut = (x: unknown) => ({
  output: [{ type: "text" as const, text: JSON.stringify(x) }],
});

function buildProxyModels() {
  return WORKERS_AI_MODELS.filter((m) => m.status === "available" && isVerifiedFreeModel(m)).map(
    (m): Model<typeof ORIVELO_PI_API> => ({
      id: m.id,
      name: m.label,
      api: ORIVELO_PI_API,
      provider: ORIVELO_PI_PROVIDER_ID,
      baseUrl: "https://orivelo-internal.local",
      reasoning: Boolean(m.capabilities.reasoning),
      input: m.capabilities.vision ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextLimit,
      maxTokens: 4096,
    }),
  );
}

function makeClosedStream(
  model: Model<typeof ORIVELO_PI_API>,
  reason: string,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const msg = {
      role: "assistant" as const,
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error" as const,
      errorMessage: reason,
      timestamp: Date.now(),
    };
    stream.push({ type: "error", reason: "error", error: msg });
    stream.end(msg);
  });
  return stream;
}

export class OriveloCodingAgentDO extends DurableObject<CodingAgentDOEnv> {
  private registry = createRegistry();
  private activeTurn: ActiveTurnRuntime | null = null;
  private startingTurn = false;
  private sql: DurableObjectStorage["sql"];
  private proxyModels = buildProxyModels();

  private harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      const models = createModels();
      const getActiveProvider = () => this.activeTurn?.provider.provider ?? null;
      const proxyStream = (
        model: Model<typeof ORIVELO_PI_API>,
        ctx: TranscriptContext,
        opts?: SimpleStreamOptions,
      ) => {
        const active = getActiveProvider();
        if (!active) {
          return makeClosedStream(
            model,
            "No authenticated coding session is attached to this Durable Object wake.",
          );
        }
        return active.streamSimple(model, ctx, opts);
      };
      models.setProvider({
        id: ORIVELO_PI_PROVIDER_ID,
        name: "Orivelo Metered Free AI",
        auth: {
          apiKey: {
            name: "Orivelo Free Workers AI Binding",
            resolve: async () => ({
              auth: { apiKey: "orivelo-free-binding" },
              source: "workers-ai-binding",
            }),
          },
        },
        getModels: () => this.proxyModels,
        stream: proxyStream as ReturnType<typeof createMeteredPiProvider>["provider"]["stream"],
        streamSimple: proxyStream,
      });

      return Harness.open(
        storage,
        instrument({
          models,
          registry: this.registry,
          settings: {
            retry: {
              enabled: true,
              maxRetries: CODING_AGENT_MAX_RETRIES,
              baseDelayMs: CODING_AGENT_RETRY_BASE_DELAY_MS,
            },
          },
        }),
        context,
      );
    },
    defaults: {
      model: { provider: ORIVELO_PI_PROVIDER_ID, id: DEFAULT_WORKERS_AI_MODEL },
      maxTurns: CODING_AGENT_MAX_TURNS,
    },
  });

  lifecycle = Lifecycle.install(this).use(this.harness);

  constructor(ctx: DurableObjectState, env: CodingAgentDOEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS orivelo_agent_runs (
        run_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        cancelled INTEGER NOT NULL DEFAULT 0,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.installProxyTools();
  }

  private requireTools() {
    if (!this.activeTurn) {
      throw new Error("No authenticated coding session is currently attached.");
    }
    return this.activeTurn.tools;
  }

  private installProxyTools() {
    this.registry.install({
      name: "orivelo-editor-tools",
      tools: [
        {
          name: "list_files",
          description: "List all non-sensitive files and folders in the pinned project",
          parameters: obj({}),
          replay: "safe",
          execute: async () => textOut(await this.requireTools().listFiles()),
        },
        {
          name: "search_files",
          description: "Search project file contents (skips sensitive files)",
          parameters: obj({
            query: str(),
            caseSensitive: opt(str()),
            limit: opt(num()),
          }),
          replay: "safe",
          execute: async (rawArgs) => {
            const args = rawArgs as { query: string; caseSensitive?: string; limit?: number };
            return textOut(
              await this.requireTools().searchFiles({
                query: args.query,
                caseSensitive: args.caseSensitive === "true",
                limit: args.limit,
              }),
            );
          },
        },
        {
          name: "read_file",
          description: "Read the latest content and revision of a file in the pinned project",
          parameters: obj({ path: str() }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(await this.requireTools().read((rawArgs as { path: string }).path)),
        },
        {
          name: "edit_file",
          description:
            "Atomically create (revision=0) or update a file with expected revision and stable operationId",
          parameters: obj({
            path: str(),
            content: str(),
            revision: num(),
            operationId: str(),
          }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().edit(
                rawArgs as {
                  path: string;
                  content: string;
                  revision: number;
                  operationId: string;
                },
              ),
            ),
        },
        {
          name: "patch_file",
          description:
            "Apply exact search/replace hunks atomically against an expected file revision with operationId",
          parameters: obj({
            path: str(),
            hunks: arr(obj({ search: str(), replace: str() })),
            revision: num(),
            operationId: str(),
          }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().patch(
                rawArgs as {
                  path: string;
                  hunks: Array<{ search: string; replace: string }>;
                  revision: number;
                  operationId: string;
                },
              ),
            ),
        },
        {
          name: "rename_file",
          description: "Atomically rename or move a file/folder with a stable operationId",
          parameters: obj({ oldPath: str(), newPath: str(), operationId: str() }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().rename(
                rawArgs as { oldPath: string; newPath: string; operationId: string },
              ),
            ),
        },
        {
          name: "delete_file",
          description: "Request deletion of a file (always pauses for user approval in Diff Review)",
          parameters: obj({ path: str() }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(await this.requireTools().requestDelete((rawArgs as { path: string }).path)),
        },
        {
          name: "analyze_project",
          description:
            "Analyze project architecture, imports/exports, symbols, diagnostics, and dependency graph via CodeGraph",
          parameters: obj({ query: opt(str()) }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().analyzeProject((rawArgs as { query?: string }).query),
            ),
        },
        {
          name: "bundle_check",
          description:
            "Run static multi-file module bundling & TypeScript transpile check (or Blood static preflight). Does NOT execute code.",
          parameters: obj({ entryPath: str() }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().bundleCheck((rawArgs as { entryPath: string }).entryPath),
            ),
        },
        {
          name: "run_tests",
          description:
            "Reports honest execution capability. No server-side arbitrary code execution is enabled on Cloudflare free tier.",
          parameters: obj({ entryPath: opt(str()) }),
          replay: "safe",
          execute: async (rawArgs) =>
            textOut(
              await this.requireTools().runVerificationNotice(
                (rawArgs as { entryPath?: string }).entryPath,
              ),
            ),
        },
      ],
    });
  }

  private getRun(runId: string): DurableRunRecord | null {
    const rows = this.sql
      .exec("SELECT * FROM orivelo_agent_runs WHERE run_id = ?", runId)
      .toArray() as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return {
      runId: String(row.run_id),
      userId: String(row.user_id),
      conversationId: String(row.conversation_id),
      projectId: String(row.project_id),
      status: String(row.status) as CodingAgentStatus,
      reason: row.reason ? String(row.reason) : null,
      cancelled: Number(row.cancelled) === 1,
      evidenceJson: String(row.evidence_json ?? "[]"),
      summary: String(row.summary ?? ""),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private upsertRun(record: Omit<DurableRunRecord, "updatedAt">) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO orivelo_agent_runs
         (run_id, user_id, conversation_id, project_id, status, reason, cancelled, evidence_json, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         status = excluded.status,
         reason = excluded.reason,
         cancelled = excluded.cancelled,
         evidence_json = excluded.evidence_json,
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
      record.runId,
      record.userId,
      record.conversationId,
      record.projectId,
      record.status,
      record.reason,
      record.cancelled ? 1 : 0,
      record.evidenceJson,
      record.summary,
      record.createdAt,
      now,
    );
  }

  private async handleRunStream(req: Request): Promise<Response> {
    const payload = (await req.json()) as {
      runId: string;
      userId: string;
      conversationId: string;
      projectId: string;
      projectName?: string;
      activeFilePath?: string;
      projectSummary?: string;
      prompt: string;
      supabaseUrl: string;
      supabaseKey: string;
    };
    // Transient RLS token passed strictly in memory via header — NEVER persisted or logged!
    const accessToken = req.headers.get("x-orivelo-supabase-token")?.trim() ?? "";
    if (
      !payload?.runId ||
      !payload?.userId ||
      !payload?.conversationId ||
      !payload?.projectId ||
      !payload?.prompt ||
      !payload?.supabaseUrl ||
      !payload?.supabaseKey ||
      !accessToken
    ) {
      return Response.json({ error: "Invalid coding agent run payload." }, { status: 400 });
    }

    const existing = this.getRun(payload.runId);
    if (existing) {
      if (
        existing.userId !== payload.userId ||
        existing.conversationId !== payload.conversationId ||
        existing.projectId !== payload.projectId
      ) {
        return Response.json({ error: "Run scope mismatch." }, { status: 403 });
      }
      if (existing.cancelled) {
        return this.singleEventSse({
          event: "task_cancelled",
          runId: existing.runId,
          status: "cancelled",
          summary: existing.summary || "**Status:** Cancelled",
          evidence: JSON.parse(existing.evidenceJson),
          replayed: true,
        });
      }
      if (
        existing.status === "completed" ||
        existing.status === "partially_completed" ||
        existing.status === "blocked" ||
        existing.status === "failed" ||
        existing.status === "awaiting_approval"
      ) {
        return this.singleEventSse({
          event: existing.status === "failed" ? "task_failed" : "task_completed",
          runId: existing.runId,
          status: existing.status,
          reason: existing.reason,
          summary: existing.summary,
          evidence: JSON.parse(existing.evidenceJson),
          replayed: true,
          done: true,
        });
      }
    }

    // Synchronous concurrency guard acquired BEFORE stream creation prevents races.
    if (this.activeTurn || this.startingTurn) {
      return Response.json(
        { error: "Another coding run is currently active in this conversation." },
        { status: 409 },
      );
    }
    this.startingTurn = true;

    // Ensure DO env vars used by metering/database helpers are visible inside process.env.
    if (typeof process !== "undefined" && process.env) {
      if (this.env.SUPABASE_SECRET_KEY && !process.env.SUPABASE_SECRET_KEY) {
        process.env.SUPABASE_SECRET_KEY = this.env.SUPABASE_SECRET_KEY;
      }
      if (this.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.NEXT_PUBLIC_SUPABASE_URL) {
        process.env.NEXT_PUBLIC_SUPABASE_URL = this.env.NEXT_PUBLIC_SUPABASE_URL;
      }
      if (this.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS && !process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS) {
        process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS = this.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS;
      }
      if (this.env.ORIVELO_CF_AI_MAX_DAILY_REQUESTS && !process.env.ORIVELO_CF_AI_MAX_DAILY_REQUESTS) {
        process.env.ORIVELO_CF_AI_MAX_DAILY_REQUESTS = this.env.ORIVELO_CF_AI_MAX_DAILY_REQUESTS;
      }
    }

    const client = createClient(payload.supabaseUrl, payload.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    }) as unknown as EditorClient;

    const enc = new TextEncoder();
    const createdAt = existing?.createdAt ?? Date.now();
    const evidence: PiEditorToolEvidence[] = [];

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let seq = 0;
        const emit = (ev: Record<string, unknown>) => {
          if (closed) return;
          try {
            seq += 1;
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ seq, runId: payload.runId, ...ev })}\n\n`),
            );
          } catch {
            closed = true;
          }
        };

        void (async () => {
          const startedAt = Date.now();
          let firstTokenAt: number | null = null;
          this.upsertRun({
            runId: payload.runId,
            userId: payload.userId,
            conversationId: payload.conversationId,
            projectId: payload.projectId,
            status: "running",
            reason: null,
            cancelled: false,
            evidenceJson: "[]",
            summary: "",
            createdAt,
          });

          const tools = createPiEditorTools(
            client,
            {
              userId: payload.userId,
              projectId: payload.projectId,
              runId: payload.runId,
              conversationId: payload.conversationId,
            },
            {
              onEvidence: (ev) => {
                evidence.push(ev);
                emit({ event: "tool_evidence", toolEvidence: ev });
              },
            },
          );
          const provider = createMeteredPiProvider({
            userId: payload.userId,
            taskId: payload.runId,
            freeOnly: true,
            binding: this.env.AI ?? null,
            onDelta: (chunk) => {
              if (firstTokenAt === null) firstTokenAt = Date.now();
              emit({ delta: chunk });
            },
          });

          this.activeTurn = {
            tools,
            provider,
            evidence,
            runId: payload.runId,
            userId: payload.userId,
            conversationId: payload.conversationId,
            projectId: payload.projectId,
          };

          const abortListener = () => {
            void this.cancelRun({
              runId: payload.runId,
              userId: payload.userId,
              conversationId: payload.conversationId,
            });
          };
          req.signal.addEventListener("abort", abortListener, { once: true });

          try {
            emit({
              event: "task_started",
              stage: "Starting durable Pi coding session",
              engine: "pi-harness",
            });
            await this.harness.root();
            const sysPrompt = buildCodingAgentSystemPrompt({
              projectId: payload.projectId,
              projectName: payload.projectName,
              activeFilePath: payload.activeFilePath,
              projectSummary: payload.projectSummary,
            });
            const receipt = await this.harness.submit(
              `${sysPrompt}\n\n[USER REQUEST]\n${payload.prompt}`,
              { operationId: payload.runId },
            );
            const opResult = await this.harness.wait(receipt.operationId);

            const after = this.getRun(payload.runId);
            const classified = classifyTerminalStatus({
              cancelled: Boolean(after?.cancelled || req.signal.aborted),
              piStatus: opResult.status,
              piReason: opResult.reason,
              evidence,
            });
            const summary = buildCodingAgentEvidenceSummary({
              status: classified.status,
              reason: classified.reason,
              evidence,
            });
            this.upsertRun({
              runId: payload.runId,
              userId: payload.userId,
              conversationId: payload.conversationId,
              projectId: payload.projectId,
              status: classified.status,
              reason: classified.reason,
              cancelled: Boolean(after?.cancelled || classified.status === "cancelled"),
              evidenceJson: JSON.stringify(evidence.slice(-80)),
              summary,
              createdAt,
            });
            emit({
              event:
                classified.status === "cancelled"
                  ? "task_cancelled"
                  : classified.status === "failed"
                    ? "task_failed"
                    : "task_completed",
              status: classified.status,
              reason: classified.reason,
              summary,
              text: opResult.text ?? "",
              evidence,
              replayed: !receipt.accepted,
              durationMs: Date.now() - startedAt,
              ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
              done: true,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Coding agent failed.";
            const after = this.getRun(payload.runId);
            const status: CodingAgentStatus = after?.cancelled ? "cancelled" : "failed";
            const summary = buildCodingAgentEvidenceSummary({
              status,
              reason: msg.slice(0, 240),
              evidence,
            });
            this.upsertRun({
              runId: payload.runId,
              userId: payload.userId,
              conversationId: payload.conversationId,
              projectId: payload.projectId,
              status,
              reason: msg.slice(0, 240),
              cancelled: Boolean(after?.cancelled),
              evidenceJson: JSON.stringify(evidence.slice(-80)),
              summary,
              createdAt,
            });
            emit({
              event: status === "cancelled" ? "task_cancelled" : "task_failed",
              status,
              error: msg.slice(0, 240),
              summary,
              evidence,
              done: true,
            });
          } finally {
            req.signal.removeEventListener("abort", abortListener);
            this.activeTurn = null;
            this.startingTurn = false;
            closed = true;
            try {
              controller.close();
            } catch {
              /* client disconnected */
            }
          }
        })();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
      },
    });
  }

  private singleEventSse(event: Record<string, unknown>): Response {
    const body = `data: ${JSON.stringify({ seq: 1, ...event })}\n\n`;
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
      },
    });
  }

  async cancelRun(params: {
    runId: string;
    userId: string;
    conversationId: string;
    projectId?: string;
  }) {
    const existing = this.getRun(params.runId);
    if (existing) {
      if (
        existing.userId !== params.userId ||
        existing.conversationId !== params.conversationId ||
        (params.projectId && existing.projectId !== params.projectId)
      ) {
        throw new Error("run_scope_mismatch");
      }
      this.upsertRun({
        ...existing,
        status: "cancelled",
        reason: "Cancelled by user.",
        cancelled: true,
        summary: "**Status:** Cancelled — Cancelled by user.",
      });
    } else {
      this.upsertRun({
        runId: params.runId,
        userId: params.userId,
        conversationId: params.conversationId,
        projectId: params.projectId || "unknown",
        status: "cancelled",
        reason: "Cancelled by user.",
        cancelled: true,
        evidenceJson: "[]",
        summary: "**Status:** Cancelled — Cancelled by user.",
        createdAt: Date.now(),
      });
    }
    await this.harness.abort({ operationId: params.runId }).catch(() => false);
    return { ok: true, status: "cancelled" as const };
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/run") {
      return this.handleRunStream(req);
    }
    if (req.method === "POST" && url.pathname === "/cancel") {
      const body = (await req.json()) as {
        runId: string;
        userId: string;
        conversationId: string;
        projectId?: string;
      };
      try {
        return Response.json(await this.cancelRun(body));
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Cancel failed." },
          { status: 403 },
        );
      }
    }
    if (req.method === "GET" && url.pathname === "/status") {
      const userId = url.searchParams.get("userId") ?? "";
      const conversationId = url.searchParams.get("conversationId") ?? "";
      const runId = url.searchParams.get("runId") ?? undefined;
      if (!userId || !conversationId) {
        return Response.json({ error: "Missing scope." }, { status: 400 });
      }
      const rows = runId
        ? this.sql
            .exec(
              "SELECT * FROM orivelo_agent_runs WHERE run_id = ? AND user_id = ? AND conversation_id = ?",
              runId,
              userId,
              conversationId,
            )
            .toArray()
        : this.sql
            .exec(
              "SELECT * FROM orivelo_agent_runs WHERE user_id = ? AND conversation_id = ? ORDER BY updated_at DESC LIMIT 20",
              userId,
              conversationId,
            )
            .toArray();
      return Response.json({
        runs: (rows as Array<Record<string, unknown>>).map((r) => ({
          runId: String(r.run_id),
          projectId: String(r.project_id),
          status: String(r.status) as CodingAgentStatus,
          reason: r.reason ? String(r.reason) : null,
          cancelled: Number(r.cancelled) === 1,
          summary: String(r.summary ?? ""),
          updatedAt: Number(r.updated_at),
        })),
      });
    }
    if (req.method === "DELETE" && url.pathname === "/purge") {
      if (this.activeTurn || this.startingTurn) {
        return Response.json(
          { error: "Cannot purge namespace while a coding run is active." },
          { status: 409 },
        );
      }
      const userId = url.searchParams.get("userId") ?? "";
      const conversationId = url.searchParams.get("conversationId") ?? "";
      const foreign = this.sql
        .exec(
          "SELECT count(*) AS count FROM orivelo_agent_runs WHERE user_id <> ? OR conversation_id <> ?",
          userId,
          conversationId,
        )
        .one() as { count: number };
      if (Number(foreign.count) > 0) {
        return Response.json({ error: "Namespace isolation violation." }, { status: 403 });
      }
      await this.harness.abort().catch(() => undefined);
      await this.harness.dispose().catch(() => undefined);
      await this.ctx.storage.deleteAll();
      return Response.json({ ok: true, purged: true });
    }
    return new Response("Not found", { status: 404 });
  }
}
